// The desktop page of Pots: a person sees and controls the bot's screen, does one step, and hands it back. Pots serves
// this page for a desktop link (/d/<token>/) and carries its WebSocket (ws) to the VNC server of the bot's screen,
// signed in already; noVNC (novnc.js) draws the picture and sends the mouse and keys. This file adds what a person on a
// phone needs: frame the marked control in the available space or reflow a resizable desktop, zoom the picture (not
// the page around it) and forward typing from the phone's keyboard. On a computer the keyboard types straight in.
// Requests go relative to the page's address, so a path that a proxy puts in front stays.

import { watchTouch } from "./touch.js";

const facts = JSON.parse(document.getElementById("pots-facts").textContent);
const W = facts.words;
const $ = (id) => document.getElementById(id);
const fill = (text, values) => text.replace(/\{(\w+)\}/g, (all, key) => (key in values ? String(values[key]) : all));
const clamp = (value, low, high) => Math.min(high, Math.max(low, value));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** A phone or a tablet: touch first, no keyboard to count on. */
const touch = matchMedia("(pointer: coarse)").matches;
const localApple = /Mac|iPhone|iPad|iPod/.test(navigator.platform || "") || /Mac OS X/.test(navigator.userAgent);
/** On a Mac, ⌘ is what Ctrl is on the desktop of a Linux or Windows computer. */
const cmdIsCtrl = localApple && facts.remote !== "darwin";

/** The desktop is at least this wide when it takes a phone's shape: browsers such as Chrome are no narrower. */
const MIN_WIDTH = 500;
const MIN_HEIGHT = 300;
/** On a computer, the desktop takes the window's size up to this. */
const MAX_WIDTH = 1920;
const MAX_HEIGHT = 1200;
/** A pinch zooms to at least 5 times the fitted picture, and on until one pixel of the desktop is three of the page's, as a
 * wide desktop of two or three displays needs on a phone. */
const MAX_ZOOM = 5;
const MAX_SCALE = 3;
const maxZoom = (fit) => Math.max(MAX_ZOOM, MAX_SCALE / fit);
/** In trackpad mode, the pointer moves this much faster than the finger. */
const PAD_SPEED = 1.5;

const base = new URL(".", location.href);

/** Pots' answer to a request under the link's address; status 0 when there was no connection. */
async function api(path, body) {
  try {
    const response = await fetch(new URL(path, base), {
      method: body === undefined ? "GET" : "POST",
      cache: "no-store",
      credentials: "same-origin",
      headers: body === undefined ? undefined : { "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    let value = {};
    try {
      value = await response.json();
    } catch {
      // not JSON
    }
    return { status: response.status, ...value };
  } catch {
    return { status: 0, ok: false };
  }
}

// ---- The link ----

/** The link's state from Pots: state, mine, now, expires, started, resizable, size, displays. */
let link = null;
/** Pots' clock minus this device's. */
let offset = 0;
let over = false;

const serverNow = () => Date.now() + offset;
const localTime = (ms) => new Date(ms - offset).toLocaleTimeString(document.documentElement.lang || [], { hour: "2-digit", minute: "2-digit" });

async function refresh() {
  const answer = await api("state");
  if (answer.status === 404) return showEnded("missing");
  if (!answer.state) return answer;
  link = answer;
  offset = answer.now - Date.now();
  if (answer.state !== "open" && answer.state !== "started") showEnded(answer.state);
  return answer;
}

// ---- The start screen ----

const startButton = $("start-button");
const startMessage = (text) => ($("start-msg").textContent = text || "");

function showStart() {
  if (!link) return;
  $("start-meta").textContent = `${fill(W.linkUntil, { time: localTime(link.expires) })} · ${fill(W.afterStart, { n: facts.minutes })}`;
  if (link.state === "started" && !link.mine) {
    startButton.disabled = true;
    startMessage(W.elsewhere);
    return;
  }
  startButton.textContent = link.state === "started" ? W.continue : W.start;
  startButton.disabled = false;
}

async function start() {
  startButton.disabled = true;
  startMessage("");
  const answer = await api("start", {});
  if (!answer.ok) {
    if (answer.status === 0) startMessage(W.network);
    else if (answer.code === "elsewhere") startMessage(W.elsewhere);
    else if (answer.code === "busy") startMessage(W.busy);
    else if (answer.code === "unreachable") startMessage(W.unreachable);
    else if (answer.code === "not-running") return waitForBot();
    else if (answer.status === 404 || answer.status === 410) return refresh();
    else startMessage(answer.error || W.network);
    startButton.disabled = answer.code === "elsewhere";
    return;
  }
  offset = answer.now - Date.now();
  link = { ...link, state: "started", mine: true, expires: answer.expires, started: answer.started, resizable: answer.resizable, size: answer.size, displays: answer.displays };
  await openSession();
}

function waitForBot() {
  $("start-msg").replaceChildren(W.notRunning, h("br"), W.notRunningText);
  import("../init/wait.js");
}

// ---- The session ----

let novnc = null;
let rfb = null;
let connected = false;
let attempts = 0;
let reconnectTimer;
let closeCode = 0;
let everConnected = false;
/** match: the desktop takes this screen's shape; whole: its own size, fitted; actual: its own size, 1:1. */
// A frame is a point in the desktop, not a scroll offset in the phone. A null scale fits the picture.
const view = { mode: "match", center: null, scale: null, focus: false };
let resizeRefused = false;
let resizeTimer;
let viewportTimer;
let trackpad = false;
let pointer = null;
let cancelTouch = () => {};
let keyboardOpen = false;
let warnedMinute = false;

function h(tag, attributes = {}, ...children) {
  const element = document.createElement(tag);
  for (const [name, value] of Object.entries(attributes)) {
    if (value === false || value === undefined || value === null) continue;
    if (name === "class") element.className = value;
    else if (name === "text") element.textContent = value;
    else if (name.startsWith("on")) element.addEventListener(name.slice(2), value);
    else element.setAttribute(name, value === true ? "" : value);
  }
  for (const child of children) if (child !== null && child !== undefined) element.append(child);
  return element;
}

const SVG = "http://www.w3.org/2000/svg";
function icon(paths, extra = []) {
  const svg = document.createElementNS(SVG, "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("aria-hidden", "true");
  for (const d of paths) {
    const path = document.createElementNS(SVG, "path");
    path.setAttribute("d", d);
    svg.append(path);
  }
  for (const [tag, attributes] of extra) {
    const element = document.createElementNS(SVG, tag);
    for (const [name, value] of Object.entries(attributes)) element.setAttribute(name, value);
    svg.append(element);
  }
  return svg;
}
const keyboardIcon = () => icon(["M6.5 10h.01M9.5 10h.01M12.5 10h.01M15.5 10h.01M18 10h.01M8 14.2h8"], [["rect", { x: "2.5", y: "6", width: "19", height: "12", rx: "2.5" }]]);
const moreIcon = () => icon([], [["circle", { cx: "5.5", cy: "12", r: "1.2" }], ["circle", { cx: "12", cy: "12", r: "1.2" }], ["circle", { cx: "18.5", cy: "12", r: "1.2" }]]);
const checkIcon = () => icon(["M5 12.5l4.5 4.5L19 7.5"]);
const linesIcon = () => icon(["M5 7h14M5 12h14M5 17h9"]);
const closeIcon = () => icon(["M6.5 6.5l11 11M17.5 6.5l-11 11"]);
const targetIcon = () => icon(["M8 4H4v4M16 4h4v4M4 16v4h4M20 16v4h-4"], [["circle", { cx: 12, cy: 12, r: 3.5 }]]);
const screensIcon = () => icon(["M8 6V4h13v10h-2M7 20h6m-3-3v3"], [["rect", { x: 3, y: 8, width: 13, height: 9, rx: 2 }]]);
const fingerIcon = () => icon(["M7 14 6 13c-2-2-4 0-2 2l4 5h9l2-4v-5l-8-2V5a2 2 0 0 0-4 0v9"]);
const pointerIcon = () => icon(["M4 3l16 12-8 .4L8 22Z"]);

function buildSession() {
  const session = h("div", { id: "session", class: touch ? "phone" : "desktop" });
  const chip = h(
    "button",
    { type: "button", class: "chip", id: "chip", "aria-label": W.task, title: W.task, "aria-expanded": "false", "aria-controls": "hint", onclick: toggleHint },
    h("i", { class: "dot", id: "dot" }),
    touch ? h("strong", { text: facts.bot }) : null,
    h("span", { class: "time", id: "time" }),
    linesIcon(),
  );
  const tool = (id, label, glyph, onclick, cls = "ib") =>
    h("button", { type: "button", class: cls, id, title: label, "aria-label": label, onclick }, glyph, h("span", { text: label }));
  const dock = h(
    "div",
    { id: "dock", class: "glass" },
    chip,
    touch ? tool("home-button", W.reset, targetIcon(), home) : null,
    touch ? tool("keyboard-button", W.keyboard, keyboardIcon(), openKeyboard) : null,
    tool("more-button", W.more, moreIcon(), () => (touch ? openSheet("more") : toggleMenu())),
    tool("done", W.done, checkIcon(), () => openSheet("hand-back"), "done"),
  );
  dragDock(dock);

  // The bot's words in full, as the start screen showed them, and how to use the page.
  const words = h("div", { class: "hint-text words", id: "hint-text" });
  for (const node of $("ask").childNodes) words.append(node.cloneNode(true));
  const inputHint = facts.input === "password" ? W.hintPassword : facts.input === "code" ? W.hintCode : facts.input === "text" ? W.hintText : null;
  const tips = touch ? [inputHint, W.gestures, W.trackpadNote] : [cmdIsCtrl ? W.keysHintMac : W.keysHint];
  const hint = h(
    "div",
    { id: "hint", class: "glass away", role: "dialog", "aria-label": W.task, hidden: true },
    h("div", { class: "hint-top" }, h("span", { text: W.asks }), h("button", { type: "button", class: "x", "aria-label": W.fold, title: W.fold, onclick: () => closeHint() }, closeIcon())),
    words,
    h("div", { class: "hint-tips" }, ...tips.filter(Boolean).map((tip) => h("p", { text: tip }))),
    h("div", { class: "hint-meta", id: "hint-meta" }),
  );
  // Read in its own time: a touch, a scroll or the mouse on it keeps it open.
  for (const type of ["pointerdown", "wheel"]) hint.addEventListener(type, holdHint, { passive: true });
  words.addEventListener("scroll", () => (holdHint(), markOverflow()), { passive: true });

  const typed = h("input", { id: "typed", autocomplete: "off", autocapitalize: "off", autocorrect: "off", spellcheck: "false", enterkeyhint: "send", "aria-label": fill(W.typeInto, {}) });
  const strip = h(
    "div",
    { id: "strip", class: "glass", hidden: true },
    h("button", { type: "button", class: "k", id: "lock", title: W.hideTyped, "aria-label": W.hideTyped, text: "🔒", onpointerdown: keepFocus, onclick: toggleLock }),
    h("label", {}, h("span", { text: W.typeInto }), h("span", { id: "turn", text: W.upright }), typed),
    h("button", { type: "button", class: "k", title: W.enter, "aria-label": W.enter, text: "⏎", onpointerdown: keepFocus, onclick: () => (sendKey("Return"), clearTyped()) }),
    h("button", { type: "button", class: "k", id: "close-keyboard", title: W.closeKeyboard, "aria-label": W.closeKeyboard, text: "⌄", onpointerdown: keepFocus, onclick: closeKeyboard }),
  );

  const tile = (glyph, label, action) =>
    h(
      "button",
      {
        type: "button",
        class: "tile",
        onclick: () => {
          closeSheets();
          action();
        },
      },
      h("i", { text: glyph }),
      label,
    );
  const arrows = h(
    "div",
    { class: "tiles", id: "arrows", hidden: true },
    tile("←", "", () => sendKey("Left")),
    tile("→", "", () => sendKey("Right")),
    tile("↑", "", () => sendKey("Up")),
    tile("↓", "", () => sendKey("Down")),
  );
  const picture = pictureControl("sheet-picture");
  const more = h(
    "div",
    { id: "more", class: "sheet", hidden: true },
    h("div", { class: "grab" }),
    touch ? h(
      "div",
      { id: "touch-tools" },
      tool("screens-button", W.screens, screensIcon(), () => (closeSheets(), openPicker())),
      tool("direct-button", W.direct, fingerIcon(), () => setPad(false)),
      tool("pad-toggle", W.trackpad, pointerIcon(), () => setPad(true)),
    ) : null,
    h(
      "div",
      { class: "tiles" },
      tile("⎋", W.esc, () => sendKey("Escape")),
      tile("⇥", W.tab, () => sendKey("Tab")),
      tile("⏎", W.enter, () => sendKey("Return")),
      tile("⌫", W.backspace, () => sendKey("BackSpace")),
      h("button", { type: "button", class: "tile", onclick: () => ($("arrows").hidden = !$("arrows").hidden) }, h("i", { text: "←→" }), "↑↓"),
      tile("⌃A", W.selectAll, () => combo("Control_L", "a")),
      tile("📋", W.paste, () => typeClipboard()),
      tile("⟳", W.reconnect, () => reconnect(true)),
    ),
    arrows,
    h(
      "div",
      { class: "list" },
      h("div", { class: "li" }, h("span", { text: W.picture }), picture),
      h("button", { type: "button", class: "li red", onclick: () => openSheet("hand-back") }, h("span", { text: W.cannotRow }), h("span", { text: "›" })),
    ),
  );
  const note = h("textarea", { id: "note", maxlength: "1000", rows: "2", placeholder: W.notePlaceholder });
  const handBack = h(
    "div",
    { id: "hand-back", class: "sheet", hidden: true, role: "dialog", "aria-labelledby": "hand-back-title" },
    h("div", { class: "grab" }),
    h("h2", { id: "hand-back-title", text: W.handBackTitle }),
    h("p", { text: W.handBackNote }),
    note,
    h("p", { class: "msg", id: "hand-back-msg", role: "alert" }),
    h("button", { type: "button", class: "pri", id: "hand-done", text: W.handBackDone, onclick: () => handBackNow("done") }),
    h("button", { type: "button", class: "sec", id: "hand-cannot", text: W.handBackCannot, onclick: () => handBackNow("cannot") }),
    h("button", { type: "button", class: "sec", text: W.keepGoing, onclick: closeSheets }),
  );
  const keyButton = (label, ...keys) => h("button", { type: "button", text: label, onclick: () => (combo(...keys), closeMenu()) });
  const menu = h(
    "div",
    { id: "menu", hidden: true },
    h("button", { type: "button", class: "li", onclick: () => (fullscreen(), closeMenu()) }, h("span", { text: W.fullscreen }), h("kbd", { text: "F" })),
    h("button", { type: "button", class: "li", onclick: () => (typeClipboard(), closeMenu()) }, h("span", { text: W.typeClipboard }), h("kbd", { text: cmdIsCtrl ? "⌘⇧V" : "" })),
    h("div", { class: "li" }, h("span", { text: W.keys })),
    h(
      "div",
      { class: "keys" },
      keyButton("Ctrl+Alt+Del", "Control_L", "Alt_L", "Delete"),
      keyButton("Alt+Tab", "Alt_L", "Tab"),
      keyButton("Alt+F4", "Alt_L", "F4"),
      keyButton("Ctrl+Esc", "Control_L", "Escape"),
      keyButton("Super", "Super_L"),
    ),
    h("div", { class: "li" }, h("span", { text: W.picture }), pictureControl("menu-picture")),
    h("button", { type: "button", class: "li", onclick: () => (reconnect(true), closeMenu()) }, h("span", { text: W.reconnect })),
    h("button", { type: "button", class: "li red", onclick: () => (closeMenu(), openSheet("hand-back")) }, h("span", { text: W.cannotRow })),
  );
  session.append(
    h("div", { id: "screen" }),
    touch ? h("div", { id: "hand-cursor", hidden: true }, pointerIcon()) : null,
    touch ? h("div", { id: "ring", hidden: true }) : null,
    touch ? h("section", { id: "picker", hidden: true },
      h("div", { class: "picker-title" }, h("strong", { id: "picker-title" }),
        h("button", { type: "button", "aria-label": W.close, onclick: closePicker }, closeIcon())),
      h("div", { id: "displays" }),
      h("div", { id: "overview" }, h("button", { type: "button", id: "map", "aria-label": W.pick }, h("canvas"))),
      h("p", { text: W.pick }),
    ) : null,
    h("div", { id: "dim", hidden: true, onclick: () => !connected && reconnect(true) }, h("p", { id: "dim-text" })),
    h("div", { id: "safe", "aria-hidden": "true" }),
    dock,
    hint,
    h("div", { id: "toast", class: "glass", hidden: true }),
    strip,
    h("div", { id: "scrim", hidden: true, onclick: closeSheets }),
    more,
    handBack,
    menu,
  );
  document.body.append(session);
  if (touch) {
    cancelTouch = watchTouch($("screen"), touchActions);
    $("direct-button").setAttribute("aria-pressed", "true");
    $("pad-toggle").setAttribute("aria-pressed", "false");
  }

  typed.addEventListener("compositionstart", () => (composing = true));
  typed.addEventListener("compositionend", () => {
    composing = false;
    syncTyped();
  });
  typed.addEventListener("input", (event) => {
    if (!event.isComposing && !composing) syncTyped();
  });
  typed.addEventListener("keydown", onTypedKey);
  applyInputKind();

  if (window.visualViewport) {
    visualViewport.addEventListener("resize", placeForKeyboard);
    visualViewport.addEventListener("scroll", placeForKeyboard);
  }
  window.addEventListener("resize", () => (placeForKeyboard(), placeDock()));
  // The dock keeps its edge when it changes size, as when the time loses a digit.
  new ResizeObserver(() => placeDock()).observe(dock);
  // A press anywhere else folds the task panel and the menu; on the picture, the press goes on to the desktop too.
  document.addEventListener("pointerdown", onPressAnywhere, true);
  if (!touch) {
    // Captured before noVNC, which keeps the keyboard's events to itself.
    window.addEventListener("keydown", onDesktopKey, true);
  }
  dockPlace = loadDockPlace();
  tick();
  placeForKeyboard();
  placeDock();
  setInterval(tick, 1000);
  setInterval(() => {
    if (!over) refresh();
  }, 15_000);
  document.addEventListener("visibilitychange", () => {
    if (document.hidden || over) return;
    refresh();
    if (!connected) reconnect(false);
  });
}

function pictureControl(id) {
  const button = (mode, label) => h("button", { type: "button", "data-mode": mode, text: label, onclick: () => setMode(mode, true) });
  return h("span", { class: "seg", id }, button("match", touch ? W.fitPhone : W.fitWindow), button("whole", W.whole), button("actual", W.actual));
}

function updatePictureControls() {
  for (const seg of document.querySelectorAll(".seg")) {
    for (const button of seg.querySelectorAll("button")) {
      button.classList.toggle("on", button.dataset.mode === view.mode);
      if (button.dataset.mode === "match") button.disabled = !canResize();
    }
  }
}

const canResize = () => !!rfb && rfb._supportsSetDesktopSize && link.resizable && !resizeRefused;

async function openSession() {
  try {
    novnc ??= await import("./novnc.js");
  } catch {
    startMessage(W.network);
    startButton.disabled = false;
    return;
  }
  if (!$("session")) buildSession();
  $("start").hidden = true;
  $("session").hidden = false;
  document.documentElement.style.overflow = "hidden";
  // Never replace several monitors with noVNC's single-screen resize request.
  view.mode = link.resizable ? "match" : "whole";
  connect();
}

function connect() {
  if (over) return;
  clearTimeout(reconnectTimer);
  dropConnection();
  dim(everConnected ? W.reconnecting : W.connecting);
  setDot("wait");
  const url = new URL("ws", base);
  url.protocol = location.protocol === "https:" ? "wss:" : "ws:";
  let r;
  try {
    r = new novnc.RFB($("screen"), url.href, { shared: true });
  } catch {
    return dropped();
  }
  rfb = r;
  closeCode = 0;
  r.scaleViewport = false;
  r.clipViewport = false;
  r.resizeSession = false;
  r.qualityLevel = 6;
  r.compressionLevel = 2;
  r.focusOnClick = !touch;
  r.background = "#000";
  r._screen.style.overflow = "hidden";
  r._sock._websocket?.addEventListener("close", (event) => (closeCode = event.code));
  hookView(r);
  hookKeyboard(r);
  r.addEventListener("connect", () => {
    if (rfb !== r) return;
    connected = true;
    attempts = 0;
    dim(null);
    setDot("on");
    if (!everConnected) {
      everConnected = true;
      home();
      if (touch && !view.focus && view.mode !== "match") openPicker();
      else openHint(true);
    }
    if (!touch) r.focus();
    applyView();
  });
  r.addEventListener("disconnect", () => {
    if (rfb !== r) return;
    cancelTouch();
    rfb = null;
    connected = false;
    dropped();
  });
  r.addEventListener("clipboard", (event) => {
    // On a computer, what is copied on the desktop is copied here too, when this page has the focus.
    if (!touch && document.hasFocus()) navigator.clipboard?.writeText(event.detail.text).catch(() => {});
  });
}

function dropConnection() {
  cancelTouch();
  closePicker();
  const old = rfb;
  rfb = null;
  connected = false;
  if (old) {
    try {
      old.disconnect();
    } catch {
      // already gone
    }
  }
}

function reconnect(now) {
  if (over) return;
  attempts = now ? 0 : attempts;
  connect();
}

async function dropped() {
  if (over) return;
  // noVNC tells of the disconnect from the socket's own close handler, before this page's handler has the close code.
  await sleep(0);
  if (over) return;
  setDot("off");
  dim(W.reconnecting);
  if (closeCode === 4001) {
    // The link was opened again in another tab or window of this browser; that one has it now.
    dim(W.elsewhere);
    return;
  }
  const state = await refresh();
  if (over) return;
  if (state.state && state.state !== "started") return;
  if (state.state === "started" && !state.mine) {
    // This browser no longer has the link's cookie: back to the start screen, which says so.
    $("session").hidden = true;
    $("start").hidden = false;
    document.documentElement.style.overflow = "";
    showStart();
    return;
  }
  clearTimeout(reconnectTimer);
  const wait = Math.min(10_000, 1_000 * 2 ** attempts);
  attempts++;
  reconnectTimer = setTimeout(() => {
    if (!document.hidden) connect();
  }, wait);
}

// ---- The picture: size, zoom and pan ----

function screenRect() {
  return $("screen").getBoundingClientRect();
}

function scaleOf(r) {
  return r._display.scale || 1;
}

/** The size the desktop should have now, or null to leave it. */
function wantedSize() {
  if (view.mode === "match") {
    if (!canResize()) return null;
    const box = screenRect();
    if (box.width < 50 || box.height < 50) return null;
    if (touch) {
      const width = Math.max(MIN_WIDTH, Math.round(box.width));
      const scale = box.width / width;
      return { width, height: Math.max(MIN_HEIGHT, Math.round(box.height / scale)) };
    }
    return { width: clamp(Math.round(box.width), MIN_WIDTH, MAX_WIDTH), height: clamp(Math.round(box.height), MIN_HEIGHT, MAX_HEIGHT) };
  }
  // The desktop's own size, as it was at Start.
  return rfb && rfb._supportsSetDesktopSize && link?.size ? { width: link.size.width, height: link.size.height } : null;
}

function requestSize() {
  const r = rfb;
  if (!r || r._rfbConnectionState !== "connected" || !r._supportsSetDesktopSize || r._pendingRemoteResize) return;
  // The desktop keeps its shape while someone types, also in the note on the hand-back sheet.
  if (!link.resizable || keyboardOpen || viewportTimer || (touch && document.activeElement === $("note"))) return;
  const want = wantedSize();
  if (!want || (want.width === r._fbWidth && want.height === r._fbHeight)) return;
  const since = Date.now() - r._lastResize;
  if (since < 250) {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(requestSize, 250 - since);
    return;
  }
  r._pendingRemoteResize = true;
  r._lastResize = Date.now();
  novnc.RFB.messages.setDesktopSize(r._sock, want.width, want.height, r._screenID, r._screenFlags);
}

/** Use the area only in the coordinate space in which the bot marked it, not after a desktop reflow. */
function target(r) {
  if (!facts.area || view.mode === "match" || !originalSize(r)) return null;
  const [x, y, width, height] = facts.area;
  if (x + width > r._fbWidth || y + height > r._fbHeight) return null;
  return { x: x + width / 2, y: y + height / 2, width, height };
}

function originalSize(r) {
  return r._fbWidth === link.size?.width && r._fbHeight === link.size?.height;
}

function fitScale(r, box) {
  return Math.min(box.width / r._fbWidth, box.height / r._fbHeight);
}

/** The picture still fills the phone. Leave room to scroll even its last row out from under a floating control. */
function aimInsets(gap = 0) {
  const inset = margins(gap);
  if (keyboardOpen) {
    inset.bottom = area().height - $("strip").offsetTop;
  } else if (dockBox) {
    const { width, height } = area();
    const { edge, left, top, right, bottom } = dockBox;
    inset[edge] = { left: right, top: bottom, right: width - left, bottom: height - top }[edge] + 8;
  }
  return inset;
}

/** Lay a marked or tapped desktop point in the clear part of the picture. A manual pan uses the entire canvas. */
function applyView() {
  const r = rfb;
  if (!r || !r._fbWidth || !r._fbHeight) return;
  const box = screenRect();
  if (box.width < 1 || box.height < 1) return;
  const fit = fitScale(r, box);
  const area = target(r);
  const spot = view.focus ? area : null;
  const center = view.center ?? spot ?? { x: r._fbWidth / 2, y: r._fbHeight / 2 };
  const aim = touch && !!(spot || center.aim);
  const inset = aim ? aimInsets() : { top: 0, right: 0, bottom: 0, left: 0 };
  const width = Math.max(1, box.width - inset.left - inset.right);
  const height = Math.max(1, box.height - inset.top - inset.bottom);
  let scale = view.scale ?? fit;
  if (spot) {
    // Enlarge a small control to a finger's width. For a larger area, leave some context on all sides.
    const room = Math.min(width / spot.width, height / spot.height) * 0.9;
    // A mouse needs no enlarged touch target and has no pan gesture. Keep at least the context of a 1:1 view.
    const desired = touch ? Math.max(1, 44 / Math.min(spot.width, spot.height)) : 1;
    scale = Math.min(room, desired);
  } else if (view.mode === "actual") scale = 1;
  scale = clamp(scale, fit, maxZoom(fit) * fit);
  r._display.scale = scale;
  // Padding extends the scroll range; it is not a border. Avoid the gaps between displays when there is enough
  // picture to fill the phone, but never trade the field itself for more scenery.
  if (touch) r._screen.style.padding = aim ? `${inset.top}px ${inset.right}px ${inset.bottom}px ${inset.left}px` : "";
  const display = aim && originalSize(r) && link.displays?.find((d) =>
    center.x >= d.x && center.x < d.x + d.width && center.y >= d.y && center.y < d.y + d.height);
  const offset = (point, room, length, start, origin, span, targetSize) => {
    const middle = point * scale - room / 2;
    if (!display || span * scale < length) return middle;
    const filled = clamp(middle, origin * scale + start, (origin + span) * scale + start - length);
    const slack = Math.max(0, (room - Math.max(44, targetSize * scale)) / 2);
    return clamp(filled, middle - slack, middle + slack);
  };
  r._screen.scrollLeft = offset(center.x, width, box.width, inset.left, display?.x, display?.width, spot?.width ?? 0);
  r._screen.scrollTop = offset(center.y, height, box.height, inset.top, display?.y, display?.height, spot?.height ?? 0);
  if (touch) {
    const label = area ? W.back : W.reset;
    const button = $("home-button");
    if (button.title !== label) {
      button.querySelector("span").textContent = label;
      button.title = label;
      button.setAttribute("aria-label", label);
    }
    if (trackpad) showPointer(r);
  }
  if (!$("hint").hidden) placeHint();
  updatePictureControls();
}

function setMode(mode, chosen) {
  if (mode === "match" && !canResize()) mode = "whole";
  // 1:1 changes only the scale. Keep looking at the same desktop point, even after a pan.
  view.center = mode === "actual" && rfb ? middle(rfb) : null;
  view.mode = mode;
  view.focus = false;
  view.scale = pointer = null;
  applyView();
  requestSize();
  if (chosen) closeSheets(), closeMenu();
}

function home() {
  cancelTouch();
  closePicker();
  const r = rfb;
  if (!r) return;
  if (view.mode === "actual") view.mode = "whole";
  view.focus = !!target(r);
  view.scale = view.center = pointer = null;
  applyView();
}

/** From page coordinates to the desktop, including any margins on a short axis. */
function desktopPoint(r, point, clip = true) {
  const rect = r._canvas.getBoundingClientRect();
  if (!clip && (point.x < rect.left || point.x >= rect.right || point.y < rect.top || point.y >= rect.bottom)) return null;
  return {
    x: clamp((point.x - rect.left) / scaleOf(r), 0, r._fbWidth - 1),
    y: clamp((point.y - rect.top) / scaleOf(r), 0, r._fbHeight - 1),
  };
}

function middle(r) {
  const box = screenRect();
  return desktopPoint(r, { x: box.left + box.width / 2, y: box.top + box.height / 2 });
}

function pagePoint(r, point) {
  const rect = r._canvas.getBoundingClientRect();
  return { x: rect.left + point.x * scaleOf(r), y: rect.top + point.y * scaleOf(r) };
}

/** Move the view only. This never sends a pointer event, even when picking a spot or zooming over a button. */
function frame(center, scale) {
  if (view.mode === "actual") view.mode = "whole";
  view.focus = false;
  view.scale = scale;
  view.center = center;
  applyView();
}

function hookView(r) {
  // noVNC calls these when the window or the desktop changes size; the page decides instead.
  let width = 0;
  let height = 0;
  r._updateScale = () => {
    if (r !== rfb) return;
    if (width !== r._fbWidth || height !== r._fbHeight) {
      // Desktop reflow invalidates a click and its zoom. A phone turn alone keeps both.
      if (width || height) {
        cancelTouch();
        closePicker();
        view.scale = view.center = pointer = null;
        view.focus = !!target(r);
      }
      width = r._fbWidth;
      height = r._fbHeight;
    }
    applyView();
  };
  r._requestRemoteResize = () => requestSize();
  const handle = r._handleExtendedDesktopSize;
  let first = true;
  r._handleExtendedDesktopSize = function () {
    const reason = this._FBU.x;
    const status = this._FBU.y;
    const done = handle.call(this);
    if (done && reason === 1 && status !== 0 && view.mode === "match") {
      // The desktop cannot take this shape; show it whole, zoomed in on the bot's area.
      resizeRefused = true;
      setMode("whole", false);
      home();
      toast(W.noResize, 4000);
    }
    if (done && first) {
      first = false;
      updatePictureControls();
    }
    return done;
  };
}

// ---- Display picker. The previews exist only while the picker is open, on the device holding the desktop. ----

let previewTimer;

function closePicker() {
  clearInterval(previewTimer);
  const picker = $("picker");
  if (!picker || picker.hidden) return;
  picker.hidden = true;
  $("displays").replaceChildren();
  const map = $("map");
  map.onclick = null;
  map.firstChild.width = 0;
  if (trackpad && rfb) showPointer(rfb);
}

function openPicker(selected) {
  const r = rfb;
  if (!connected || !r) return;
  closeHint();
  closePicker();
  cancelTouch();
  const displays = originalSize(r) ? link.displays : null;
  const choose = selected === undefined && displays?.length > 1;
  const desktop = { x: 0, y: 0, width: r._fbWidth, height: r._fbHeight };
  const previews = [];
  const add = (canvas, rect, limit) => {
    const scale = Math.min(limit / Math.max(rect.width, rect.height), 1);
    canvas.width = Math.max(1, Math.round(rect.width * scale));
    canvas.height = Math.max(1, Math.round(rect.height * scale));
    previews.push({ canvas, rect });
  };
  const label = (index) => fill(W.screen, { n: index + 1 });
  $("picker").hidden = false;
  $("hand-cursor").hidden = true;
  $("displays").hidden = !choose;
  $("overview").hidden = !!choose;
  if (choose) {
    $("picker-title").textContent = W.chooseScreen;
    displays.forEach((display, i) => {
      const canvas = h("canvas");
      add(canvas, display, 500);
      $("displays").append(h("button", { type: "button", "data-display": i, onclick: () => openPicker(i) }, canvas, label(i)));
    });
  } else {
    const rect = displays?.[selected] ?? desktop;
    $("picker-title").textContent = rect === desktop ? W.whole : label(selected);
    const map = $("map");
    add(map.firstChild, rect, 1600);
    map.onclick = (event) => {
      if (!connected || rfb !== r) return;
      const box = map.firstChild.getBoundingClientRect();
      const fx = event.detail ? (event.clientX - box.left) / box.width : 0.5;
      const fy = event.detail ? (event.clientY - box.top) / box.height : 0.5;
      if (fx < 0 || fx > 1 || fy < 0 || fy > 1) return;
      closePicker();
      pointer = null;
      frame({ x: rect.x + rect.width * fx, y: rect.y + rect.height * fy, aim: true }, Math.max(1, scaleOf(r)));
    };
  }
  // The first screen update often arrives after connect. Keep the previews live without copying the framebuffer
  // at full resolution or sampling its colours to guess display boundaries.
  const draw = () => {
    if (r !== rfb || !connected || desktop.width !== r._fbWidth || desktop.height !== r._fbHeight) return closePicker();
    for (const { canvas, rect } of previews) {
      const ctx = canvas.getContext("2d");
      ctx.drawImage(r._canvas, rect.x, rect.y, rect.width, rect.height, 0, 0, canvas.width, canvas.height);
      const spot = target(r);
      if (spot && spot.x >= rect.x && spot.y >= rect.y && spot.x < rect.x + rect.width && spot.y < rect.y + rect.height) {
        const radius = Math.max(7, Math.min(canvas.width, canvas.height) * 0.055);
        ctx.beginPath();
        ctx.arc((spot.x - rect.x) * canvas.width / rect.width, (spot.y - rect.y) * canvas.height / rect.height, radius, 0, 2 * Math.PI);
        ctx.strokeStyle = "#07302a";
        ctx.lineWidth = radius * 0.28;
        ctx.stroke();
        ctx.strokeStyle = "#abffdc";
        ctx.lineWidth = radius * 0.15;
        ctx.stroke();
      }
    }
  };
  draw();
  previewTimer = setInterval(draw, 500);
}

// ---- Touch: one finger moves the picture or the pointer; two scroll at every scale. ----

function setPad(on) {
  closeSheets();
  cancelTouch();
  trackpad = on;
  $("direct-button").setAttribute("aria-pressed", String(!on));
  $("pad-toggle").setAttribute("aria-pressed", String(on));
  pointer = null;
  if (trackpad && rfb) showPointer(rfb);
  else $("hand-cursor").hidden = true;
}

function mark(id, point) {
  const element = $(id);
  element.hidden = !point;
  if (!point) return;
  const session = $("session").getBoundingClientRect();
  element.style.left = `${point.x - session.left}px`;
  element.style.top = `${point.y - session.top}px`;
}

function showPointer(r) {
  const box = screenRect();
  let position = pointer && pagePoint(r, pointer);
  if (!position || position.x < box.left || position.x >= box.right || position.y < box.top || position.y >= box.bottom) {
    pointer = view.focus ? target(r) ?? middle(r) : middle(r);
    position = pagePoint(r, pointer);
  }
  mark("hand-cursor", $("picker").hidden ? position : null);
}

function sendPointer(point, mask) {
  if (connected && rfb) novnc.RFB.messages.pointerEvent(rfb._sock, Math.floor(point.x), Math.floor(point.y), mask);
}

/** Only movement at an edge scrolls the picture beneath the trackpad's pointer. */
function movePad(r, dx, dy) {
  const scale = scaleOf(r);
  pointer.x = clamp(pointer.x + dx * PAD_SPEED / scale, 0, r._fbWidth - 1);
  pointer.y = clamp(pointer.y + dy * PAD_SPEED / scale, 0, r._fbHeight - 1);
  const point = pagePoint(r, pointer);
  const box = screenRect();
  const x = point.x - clamp(point.x, box.left + 18, box.right - 18);
  const y = point.y - clamp(point.y, box.top + 18, box.bottom - 18);
  if (x || y) {
    const center = middle(r);
    frame({ x: center.x + x / scale, y: center.y + y / scale }, scale);
  } else showPointer(r);
}

let held = null;
const touchActions = {
  ready: () => !!rfb && connected && $("picker").hidden && $("scrim").hidden,
  click(point, mask) {
    const at = trackpad ? pointer : desktopPoint(rfb, point, false);
    if (!at) return;
    if (mask === 1) {
      // Keep framing the whole marked field if that is what they tapped. Otherwise follow the tapped point
      // at this scale. Do not jump to it until the available space actually changes.
      const spot = view.focus && target(rfb);
      if (!spot || Math.abs(at.x - spot.x) > spot.width / 2 || Math.abs(at.y - spot.y) > spot.height / 2) {
        view.center = { ...at, aim: true };
        view.scale = scaleOf(rfb);
        view.focus = false;
      }
      if (keyboardOpen) clearTyped();
    }
    sendPointer(at, mask);
    sendPointer(at, 0);
  },
  ring(point) {
    mark("ring", point && trackpad ? pagePoint(rfb, pointer) : point);
  },
  press(point) {
    held = trackpad ? pointer : desktopPoint(rfb, point, false);
    if (held) sendPointer(held, 1);
  },
  release() {
    if (held) sendPointer(held, 0);
    held = null;
  },
  slide(point, dx, dy, drag) {
    const r = rfb;
    if (drag && !held) return;
    if (trackpad) movePad(r, dx, dy);
    if (drag) {
      held = trackpad ? pointer : desktopPoint(r, point);
      sendPointer(held, 1);
      mark("ring", pagePoint(r, held));
    } else if (trackpad) sendPointer(pointer, 0);
    else {
      const center = middle(r);
      const scale = scaleOf(r);
      frame({ x: center.x - dx / scale, y: center.y - dy / scale }, scale);
    }
  },
  pinch(from, to) {
    const r = rfb;
    const box = screenRect();
    const fit = fitScale(r, box);
    const scale = clamp(scaleOf(r) * to.distance / Math.max(from.distance, 1), fit, maxZoom(fit) * fit);
    const spot = desktopPoint(r, from);
    frame({ x: spot.x + (box.left + box.width / 2 - to.x) / scale, y: spot.y + (box.top + box.height / 2 - to.y) / scale }, scale);
  },
};

// ---- Keys and typing ----

function keysym(name) {
  if (name.length === 1) return novnc.keysyms.lookup(name.codePointAt(0));
  return novnc.KeyTable[`XK_${name}`];
}

function sendKey(name) {
  rfb?.sendKey(keysym(name), null);
}

/** Press keys together, as Ctrl+Alt+Del: down in order, up in reverse. */
function combo(...names) {
  if (!rfb) return;
  for (const name of names) rfb.sendKey(keysym(name), null, true);
  for (const name of [...names].reverse()) rfb.sendKey(keysym(name), null, false);
}

let typing = Promise.resolve();

/**
 * Type text as key presses, in order. A capital letter is sent with Shift held, which some VNC servers need (x0vncserver
 * types it in lower case without). A character outside ASCII waits a moment, while the server maps it to a key.
 */
function typeText(text) {
  const chars = Array.from(text);
  typing = typing.then(async () => {
    for (const char of chars) {
      const r = rfb;
      if (!r) return;
      if (char === "\n" || char === "\r") r.sendKey(novnc.KeyTable.XK_Return, "Enter");
      else if (char === "\t") r.sendKey(novnc.KeyTable.XK_Tab, "Tab");
      else {
        const capital = char !== char.toLowerCase() && char === char.toUpperCase();
        if (capital) r.sendKey(novnc.KeyTable.XK_Shift_L, "ShiftLeft", true);
        r.sendKey(novnc.keysyms.lookup(char.codePointAt(0)), null);
        if (capital) r.sendKey(novnc.KeyTable.XK_Shift_L, "ShiftLeft", false);
        if (char.codePointAt(0) > 0x7e) await sleep(25);
      }
    }
  });
  return typing;
}

async function typeClipboard() {
  let text;
  try {
    text = await navigator.clipboard.readText();
  } catch {
    return toast(W.clipboardDenied, 3500);
  }
  if (!text) return toast(W.clipboardEmpty, 3000);
  await typeText(text);
  toast(fill(W.typed, { n: Array.from(text).length }), 2500);
}

function hookKeyboard(r) {
  if (!cmdIsCtrl) return;
  // ⌘ on a Mac becomes Ctrl on the desktop, so ⌘C copies and ⌘V pastes there.
  const forward = r._keyboard.onkeyevent;
  r._keyboard.onkeyevent = (sym, code, down, numlock, capslock) => {
    if (sym === novnc.KeyTable.XK_Super_L || sym === novnc.KeyTable.XK_Super_R) {
      sym = sym === novnc.KeyTable.XK_Super_L ? novnc.KeyTable.XK_Control_L : novnc.KeyTable.XK_Control_R;
      code = sym === novnc.KeyTable.XK_Control_L ? "ControlLeft" : "ControlRight";
    }
    return forward(sym, code, down, numlock, capslock);
  };
}

function onDesktopKey(event) {
  if (event.target instanceof HTMLTextAreaElement || event.target instanceof HTMLInputElement) return;
  const hint = $("hint");
  if (event.key === "Escape" && !hint.hidden && !hint.classList.contains("away")) {
    // Esc folds the task panel first; the next one goes to the desktop.
    event.preventDefault();
    event.stopPropagation();
    return closeHint();
  }
  if (!$("menu").hidden) {
    // With the menu open, these keys are the menu's, not the desktop's.
    if (event.key === "Escape" || event.key === "f" || event.key === "F") {
      event.preventDefault();
      event.stopPropagation();
      if (event.key !== "Escape") fullscreen();
      return closeMenu();
    }
  }
  if (cmdIsCtrl && event.metaKey && event.shiftKey && event.code === "KeyV") {
    event.preventDefault();
    event.stopPropagation();
    typeClipboard();
  }
}

// The typing field: what is typed there goes to the desktop as it is typed. An input method's characters go when they
// are chosen. An edit in the middle moves the desktop's cursor there and back.
let composing = false;
let sent = "";
let locked = false;

function applyInputKind() {
  const typed = $("typed");
  if (facts.input === "password") {
    typed.setAttribute("autocomplete", "current-password");
    locked = true;
  } else if (facts.input === "code") {
    typed.setAttribute("autocomplete", "one-time-code");
    typed.setAttribute("inputmode", "numeric");
  }
  setLock(locked);
}

function setLock(on) {
  locked = on;
  $("typed").type = on ? "password" : "text";
  $("lock").classList.toggle("on", on);
}

function toggleLock() {
  setLock(!locked);
  $("typed").focus();
}

function keepFocus(event) {
  // A button next to the field must not take the focus: that would close the phone's keyboard.
  event.preventDefault();
}

function clearTyped() {
  $("typed").value = "";
  sent = "";
}

function syncTyped() {
  const before = Array.from(sent);
  const now = Array.from($("typed").value);
  let start = 0;
  while (start < before.length && start < now.length && before[start] === now[start]) start++;
  let end = 0;
  while (end < before.length - start && end < now.length - start && before[before.length - 1 - end] === now[now.length - 1 - end]) end++;
  const removed = before.length - start - end;
  const added = now.slice(start, now.length - end).join("");
  sent = now.join("");
  if (removed === 0 && !added) return;
  // In order with the characters still on their way: moves and deletions wait for them too.
  typing = typing.then(() => {
    for (let index = 0; index < end; index++) sendKey("Left");
    for (let index = 0; index < removed; index++) sendKey("BackSpace");
  });
  typeText(added);
  if (end > 0) {
    typing = typing.then(() => {
      for (let index = 0; index < end; index++) sendKey("Right");
    });
  }
}

function onTypedKey(event) {
  if (event.isComposing || composing) return;
  const empty = $("typed").value === "";
  if (event.key === "Enter") {
    event.preventDefault();
    sendKey("Return");
    clearTyped();
  } else if (event.key === "Tab") {
    event.preventDefault();
    sendKey("Tab");
  } else if (event.key === "Escape") {
    sendKey("Escape");
  } else if (empty && event.key === "Backspace") {
    event.preventDefault();
    sendKey("BackSpace");
  } else if (empty && ["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"].includes(event.key)) {
    event.preventDefault();
    sendKey(event.key.slice(5));
  }
}

function openKeyboard() {
  closePicker();
  closeSheets();
  closeHint();
  cancelTouch();
  keyboardOpen = true;
  $("strip").hidden = false;
  $("session").classList.add("typing");
  placeForKeyboard();
  $("typed").focus({ preventScroll: true });
}

function closeKeyboard() {
  $("typed").blur();
  $("strip").hidden = true;
  $("session").classList.remove("typing");
  keyboardOpen = false;
  clearTyped();
  placeForKeyboard();
  placeDock();
}

/** The visual viewport leaves out the keyboard. On iOS it can also move without changing height. Lay out the entire
 * session in that space: the desktop, its typing strip and the note on the hand-back sheet use the same coordinates. */
function placeForKeyboard() {
  const session = $("session");
  if (!session || !touch) return;
  // Follow the keyboard animation here, but resize the computer only after it settles. Safari's visual viewport
  // may stay shorter than innerHeight even with the keyboard closed, so never wait for the two heights to match.
  clearTimeout(viewportTimer);
  viewportTimer = setTimeout(() => {
    viewportTimer = null;
    requestSize();
  }, 250);
  const viewport = window.visualViewport;
  const width = viewport?.width ?? innerWidth;
  const height = viewport?.height ?? innerHeight;
  session.style.top = `${viewport?.offsetTop ?? 0}px`;
  session.style.left = `${viewport?.offsetLeft ?? 0}px`;
  session.style.width = `${width}px`;
  session.style.height = `${height}px`;
  session.classList.toggle("landscape", innerWidth > innerHeight);
  session.classList.toggle("short", keyboardOpen && height < 110);
  placeDock();
  applyView();
}

// ---- The floating controls ----

/** The size of the page, where the controls float. */
function area() {
  const session = $("session");
  return { width: session.clientWidth, height: session.clientHeight };
}

/** How far the controls keep from each edge: a little, and more where a phone's notch or rounded corners are. */
function margins(gap = 12) {
  const safe = getComputedStyle($("safe"));
  return {
    top: gap + (parseFloat(safe.paddingTop) || 0),
    right: gap + (parseFloat(safe.paddingRight) || 0),
    bottom: gap + (parseFloat(safe.paddingBottom) || 0),
    left: gap + (parseFloat(safe.paddingLeft) || 0),
  };
}

const DOCK_KEY = "pots-desktop-dock";
const EDGES = ["top", "right", "bottom", "left"];
/** The edge the dock is on, and where along it its middle is, from 0 to 1. Null: where it starts. */
let dockPlace = null;
/** Where the dock is, or is going: the panel, the menu and messages go next to it. */
let dockBox = null;
let dragging = false;

function loadDockPlace() {
  try {
    const place = JSON.parse(localStorage.getItem(DOCK_KEY) || "null");
    if (place && EDGES.includes(place.edge) && place.at >= 0 && place.at <= 1) return place;
  } catch {
    // no storage, or not ours
  }
  return null;
}

function saveDockPlace() {
  try {
    localStorage.setItem(DOCK_KEY, JSON.stringify(dockPlace));
  } catch {
    // the browser keeps nothing; the dock starts where it starts next time
  }
}

const upright = (edge) => edge === "left" || edge === "right";

/** Put the dock on its edge, and what goes with it next to it. */
function placeDock() {
  const dock = $("dock");
  if (!dock || dragging || dock.hidden || keyboardOpen) return;
  const { width, height } = area();
  const m = margins();
  const place = dockPlace ?? { edge: touch && width > height ? "right" : "bottom", at: 0.5 };
  const fit = (edge) => {
    dock.classList.toggle("side", upright(edge));
    const room = upright(edge) ? height - m.top - m.bottom : width - m.left - m.right;
    const length = () => (upright(edge) ? dock.offsetHeight : dock.offsetWidth);
    dock.classList.remove("tight", "tighter");
    if (length() > room) dock.classList.add("tight");
    if (length() > room) dock.classList.add("tighter");
    return length() <= room;
  };
  let edge = place.edge;
  if (!fit(edge) && touch) {
    // A very short edge cannot hold five touch targets. Use the longer edge rather than hiding Done.
    edge = width > height ? "bottom" : "right";
    fit(edge);
  }
  const w = dock.offsetWidth;
  const h = dock.offsetHeight;
  let left;
  let top;
  if (upright(edge)) {
    left = edge === "left" ? m.left : width - w - m.right;
    top = clamp(place.at * height - h / 2, m.top, height - h - m.bottom);
  } else {
    top = edge === "top" ? m.top : height - h - m.bottom;
    left = clamp(place.at * width - w / 2, m.left, width - w - m.right);
  }
  dock.style.left = `${Math.round(left)}px`;
  dock.style.top = `${Math.round(top)}px`;
  dockBox = { edge, left, top, right: left + w, bottom: top + h, width: w, height: h };
  placeHint();
  placeMenu();
  placeToast();
}

/** The edge nearest to a point, for the screen's shape: a point a fifth of the way across is as near as one a fifth of the way down. */
function nearestEdge(x, y) {
  const { width, height } = area();
  const distance = { left: x / width, right: (width - x) / width, top: y / height, bottom: (height - y) / height };
  return EDGES.reduce((best, edge) => (distance[edge] < distance[best] ? edge : best));
}

/**
 * The dock moves with a finger or the mouse, from anywhere on it, and stays on the edge it is let go nearest to:
 * upright on the left or right, lying on the top or bottom. A drag is not a press of the button it started on.
 */
function dragDock(dock) {
  let start = null;
  const move = (event) => {
    if (!start || event.pointerId !== start.id) return;
    if (!start.moved && Math.hypot(event.clientX - start.x, event.clientY - start.y) < 10) return;
    if (!start.moved) {
      start.moved = true;
      dragging = true;
      // From here the dock has the pointer, also off its edge; a mouse that left the dock before this still drags it.
      try {
        dock.setPointerCapture(event.pointerId);
      } catch {
        // the pointer is gone already
      }
      dock.classList.add("dragging");
      closeHint();
      closeMenu();
    }
    start.edge = nearestEdge(event.clientX, event.clientY);
    dock.classList.toggle("side", upright(start.edge));
    const { width, height } = area();
    const w = dock.offsetWidth;
    const h = dock.offsetHeight;
    const left = upright(start.edge) ? event.clientX - w / 2 : event.clientX - start.along * w;
    const top = upright(start.edge) ? event.clientY - start.along * h : event.clientY - h / 2;
    dock.style.left = `${clamp(left, 4, width - w - 4)}px`;
    dock.style.top = `${clamp(top, 4, height - h - 4)}px`;
  };
  const listen = (on) => {
    for (const [type, handler] of [["pointermove", move], ["pointerup", end], ["pointercancel", end]]) {
      if (on) window.addEventListener(type, handler, true);
      else window.removeEventListener(type, handler, true);
    }
  };
  const end = (event) => {
    if (!start || event.pointerId !== start.id) return;
    listen(false);
    if (start.moved) {
      const swallow = (click) => (click.stopPropagation(), click.preventDefault());
      dock.addEventListener("click", swallow, { capture: true, once: true });
      // Some phones send no click after a drag. Do not eat the next tap, even if it comes at once.
      const allowTap = () => dock.removeEventListener("click", swallow, true);
      dock.addEventListener("pointerdown", allowTap, { once: true });
      setTimeout(allowTap, 300);
      const rect = dock.getBoundingClientRect();
      const { width, height } = area();
      const at = upright(start.edge) ? (rect.top + rect.height / 2) / height : (rect.left + rect.width / 2) / width;
      dockPlace = { edge: start.edge, at: clamp(Math.round(at * 1000) / 1000, 0, 1) };
      saveDockPlace();
      dragging = false;
      dock.classList.remove("dragging");
      placeDock();
      if (touch && (view.focus || view.center?.aim)) applyView();
    }
    start = null;
  };
  dock.addEventListener("pointerdown", (event) => {
    if (event.button > 0) return;
    if (start) {
      // The last press never ended here, as when it was let go outside the window: this one starts anew.
      listen(false);
      dragging = false;
      dock.classList.remove("dragging");
    }
    const rect = dock.getBoundingClientRect();
    const side = dock.classList.contains("side");
    // Where along the dock it was taken, kept when it turns, so the finger stays on the same button.
    const along = side ? (event.clientY - rect.top) / rect.height : (event.clientX - rect.left) / rect.width;
    start = { x: event.clientX, y: event.clientY, id: event.pointerId, moved: false, along, edge: null };
    listen(true);
  });
  // A drag let go at speed is no fling for the browser, which would let the next tap only stop that fling.
  dock.addEventListener("touchmove", (event) => start?.moved && event.preventDefault(), { passive: false });
}

/**
 * Put a floating element next to the dock: beside it when the dock stands upright on a side, else above it when the
 * dock is in the lower half, below it when in the upper half. It gets no larger than the room there.
 */
function placeNear(element, anchor, beside, tallest = Infinity, m = margins()) {
  const { width, height } = area();
  const gap = 10;
  element.style.maxWidth = `${width - m.left - m.right}px`;
  element.style.maxHeight = "";
  let left;
  let top;
  if (beside) {
    const toLeft = anchor.left - m.left > width - m.right - anchor.right;
    const room = toLeft ? anchor.left - gap - m.left : width - anchor.right - gap - m.right;
    element.style.maxWidth = `${Math.max(120, touch ? Math.min(room, width * 0.42) : room)}px`;
    element.style.maxHeight = `${Math.min(tallest, height - m.top - m.bottom)}px`;
    const w = element.offsetWidth;
    const h = element.offsetHeight;
    left = toLeft ? anchor.left - gap - w : anchor.right + gap;
    top = clamp(anchor.top + anchor.height / 2 - h / 2, m.top, height - m.bottom - h);
  } else {
    const above = anchor.top - m.top > height - m.bottom - anchor.bottom;
    element.style.maxHeight = `${Math.min(tallest, Math.max(80, above ? anchor.top - gap - m.top : height - anchor.bottom - gap - m.bottom))}px`;
    const w = element.offsetWidth;
    const h = element.offsetHeight;
    top = above ? anchor.top - gap - h : anchor.bottom + gap;
    left = clamp(anchor.left + anchor.width / 2 - w / 2, m.left, width - m.right - w);
  }
  element.style.left = `${Math.round(left)}px`;
  element.style.top = `${Math.round(top)}px`;
  return { left, top, right: left + element.offsetWidth, bottom: top + element.offsetHeight, width: element.offsetWidth, height: element.offsetHeight };
}

// The task button opens the bot's words in full. Show them briefly on entry if they fit next to the dock.

let hintTimer;
let hintBox = null;
let hintFolding;

/** How long the panel stays open by itself at the start: longer for more words, from 5 to 10 seconds. */
const hintMs = () => clamp(3500 + 45 * Array.from(facts.text).length, 5000, 10_000);

function placeHint() {
  const hint = $("hint");
  if (!hint || hint.hidden || !dockBox) return;
  const auto = hint.classList.contains("auto");
  const spot = rfb && (view.focus ? target(rfb) : view.center?.aim && view.center);
  const screen = screenRect();
  const point = spot && pagePoint(rfb, spot);
  const x = point && point.x - screen.left;
  const y = point && point.y - screen.top;
  const halfWidth = spot && (spot.width ?? 0) * scaleOf(rfb) / 2;
  const halfHeight = spot && (spot.height ?? 0) * scaleOf(rfb) / 2;
  if (!auto && touch && spot) {
    // On request, make room for the words next to the mark without moving the picture.
    const m = aimInsets(12);
    const beside = screen.width > screen.height;
    const dx = Math.min(halfWidth, Math.max(0, x - m.left - 160, screen.width - m.right - x - 160));
    const dy = Math.min(halfHeight, Math.max(0, y - m.top - 90, screen.height - m.bottom - y - 90));
    const anchor = { left: x - dx, top: y - dy, right: x + dx, bottom: y + dy, width: 2 * dx, height: 2 * dy };
    hintBox = placeNear(hint, anchor, beside, beside ? Infinity : screen.height * 0.42, m);
  } else {
    const side = $("dock").classList.contains("side");
    const limit = touch ? screen.height * 0.42 : auto ? Math.max(200, screen.height / 2) : Infinity;
    hintBox = placeNear(hint, dockBox, side, side ? Infinity : limit);
    // Check the actual panel against the whole mark, not just its centre. Measure before it fades in,
    // and again if the page changes shape while it is open.
    const overlaps = spot && x + halfWidth > hintBox.left && x - halfWidth < hintBox.right &&
      y + halfHeight > hintBox.top && y - halfHeight < hintBox.bottom;
    if (auto && (hint.scrollHeight > hint.clientHeight || overlaps)) {
      closeHint(false, true);
      return;
    }
  }
  markOverflow();
  // It grows out of the task button, and folds back into it.
  const rect = $("chip").getBoundingClientRect();
  const fromX = rect.left + rect.width / 2 - hintBox.left;
  const fromY = rect.top + rect.height / 2 - hintBox.top;
  hint.style.setProperty("--from-x", `${Math.round(fromX)}px`);
  hint.style.setProperty("--from-y", `${Math.round(fromY)}px`);
}

/** Long words fade at the edge where there is more to scroll to. */
function markOverflow() {
  const words = $("hint-text");
  words.classList.toggle("more-above", words.scrollTop > 2);
  words.classList.toggle("more-below", words.scrollTop + words.clientHeight < words.scrollHeight - 2);
}

function openHint(byItself) {
  const hint = $("hint");
  if (!hint || over) return;
  closeMenu();
  closePicker();
  clearTimeout(hintTimer);
  clearTimeout(hintFolding);
  hint.hidden = false;
  hint.classList.toggle("auto", !!byItself);
  $("chip").classList.add("on");
  $("chip").classList.remove("pulse");
  $("chip").setAttribute("aria-expanded", "true");
  placeHint();
  if (hint.hidden) return;
  hint.getBoundingClientRect();
  hint.classList.remove("away");
  placeToast();
  if (byItself) hintTimer = setTimeout(() => closeHint(true), hintMs());
  if (rfb && !touch) rfb.focus();
}

/** Fold the panel into the task button. byItself: its time at the start is up, unless the person is reading it. */
function closeHint(byItself, immediately = false) {
  const hint = $("hint");
  if (!hint || hint.hidden || (!immediately && hint.classList.contains("away"))) return;
  clearTimeout(hintTimer);
  if (byItself && !touch && hint.matches(":hover")) {
    hintTimer = setTimeout(() => closeHint(true), 2000);
    return;
  }
  hint.classList.add("away");
  const chip = $("chip");
  chip.classList.remove("on");
  chip.setAttribute("aria-expanded", "false");
  if (byItself) {
    // Where the words went: the task button glows twice.
    chip.classList.remove("pulse");
    chip.getBoundingClientRect();
    chip.classList.add("pulse");
  }
  const hide = () => {
    hint.hidden = true;
    hintBox = null;
    placeToast();
  };
  if (immediately) hide();
  else hintFolding = setTimeout(hide, 230);
  if (rfb && !touch) rfb.focus();
}

function toggleHint() {
  const hint = $("hint");
  if (hint.hidden || hint.classList.contains("away")) openHint(false);
  else closeHint();
}

/** The person reads the panel: it stays open until they fold it or press somewhere else. */
function holdHint() {
  clearTimeout(hintTimer);
}

function onPressAnywhere(event) {
  const target = event.target;
  const hint = $("hint");
  if (hint && !hint.hidden && !hint.contains(target) && !$("chip").contains(target)) closeHint();
  const menu = $("menu");
  if (menu && !menu.hidden && !menu.contains(target) && !$("more-button").contains(target)) closeMenu();
}

function placeMenu() {
  const menu = $("menu");
  if (!menu || menu.hidden || !dockBox) return;
  placeNear(menu, dockBox, $("dock").classList.contains("side"));
}

function toggleMenu() {
  const menu = $("menu");
  if (!menu.hidden) return closeMenu();
  closeHint();
  menu.hidden = false;
  updatePictureControls();
  placeMenu();
}

function closeMenu() {
  const menu = $("menu");
  if (!menu || menu.hidden) return;
  menu.hidden = true;
  if (rfb && !touch) rfb.focus();
}

function openSheet(id) {
  cancelTouch();
  closePicker();
  closeMenu();
  closeHint();
  if (keyboardOpen) closeKeyboard();
  for (const sheet of document.querySelectorAll(".sheet")) sheet.hidden = sheet.id !== id;
  $("scrim").hidden = false;
  if (id === "hand-back") $("hand-back-msg").textContent = "";
  updatePictureControls();
  placeForKeyboard();
}

function closeSheets() {
  for (const sheet of document.querySelectorAll(".sheet")) sheet.hidden = true;
  $("scrim").hidden = true;
  $("arrows").hidden = true;
  if (rfb && !touch) rfb.focus();
}

let toastTimer;
function toast(text, ms) {
  const element = $("toast");
  if (!element) return;
  clearTimeout(toastTimer);
  element.textContent = text;
  element.hidden = false;
  element.style.opacity = "1";
  placeToast();
  toastTimer = setTimeout(() => {
    element.style.opacity = "0";
    toastTimer = setTimeout(() => (element.hidden = true), 700);
  }, ms);
}

/** A message goes next to the controls, past the panel when it is open: above the typing strip while the keyboard is up. */
function placeToast() {
  const element = $("toast");
  if (!element || element.hidden) return;
  const strip = $("strip");
  let anchor = !strip.hidden ? strip.getBoundingClientRect() : dockBox;
  if (!anchor) return;
  if (strip.hidden && hintBox) {
    const left = Math.min(anchor.left, hintBox.left);
    const top = Math.min(anchor.top, hintBox.top);
    const right = Math.max(anchor.right, hintBox.right);
    const bottom = Math.max(anchor.bottom, hintBox.bottom);
    anchor = { left, top, right, bottom, width: right - left, height: bottom - top };
  }
  placeNear(element, anchor, strip.hidden && $("dock").classList.contains("side"));
}

function dim(text) {
  const element = $("dim");
  if (!element) return;
  element.hidden = !text;
  $("dim-text").textContent = text || "";
}

function setDot(state) {
  const dot = $("dot");
  if (!dot) return;
  dot.classList.toggle("on", state === "on");
  dot.classList.toggle("off", state === "off");
}

function tick() {
  if (!link || over || !$("time")) return;
  const left = link.expires - serverNow();
  if (left <= 0) {
    $("time").textContent = "0:00";
    refresh();
    return;
  }
  const seconds = Math.ceil(left / 1000);
  $("time").textContent = `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
  $("time").classList.toggle("low", left < 120_000);
  $("hint-meta").textContent = fill(W.hintMeta, { time: localTime(link.expires) });
  if (left < 60_000 && !warnedMinute) {
    warnedMinute = true;
    toast(W.oneMinute, 4000);
  }
}

function fullscreen() {
  const element = document.documentElement;
  if (document.fullscreenElement) document.exitFullscreen?.();
  else element.requestFullscreen?.().catch(() => {});
}

// ---- Handing back, and the end ----

async function handBackNow(how) {
  const buttons = [$("hand-done"), $("hand-cannot")];
  for (const button of buttons) button.disabled = true;
  const answer = await api("end", { how, note: $("note").value });
  for (const button of buttons) button.disabled = false;
  if (answer.ok) return showEnded(how, answer.restored);
  if (answer.status === 410 || answer.status === 404) {
    await refresh();
    return;
  }
  $("hand-back-msg").textContent = answer.status === 0 ? W.network : fill(W.failed, { reason: answer.error || answer.status });
}

function showEnded(state, restored) {
  if (over) return;
  over = true;
  clearTimeout(reconnectTimer);
  dropConnection();
  closePicker();
  document.documentElement.style.overflow = "";
  $("session")?.remove();
  $("start").hidden = true;
  const words =
    state === "done"
      ? [W.endedDone, W.endedDoneText]
      : state === "cannot"
        ? [W.endedCannot, W.endedCannotText]
        : state === "expired"
          ? [W.endedExpired, W.endedExpiredText]
          : state === "revoked"
            ? [W.endedRevoked, W.endedRevokedText]
            : [W.notFound, W.notFoundText];
  const good = state === "done" || state === "cannot";
  document.body.append(
    h(
      "main",
      { class: "page ended" },
      h("div", { class: `check ${good ? "good" : "gone"}`, "aria-hidden": "true" }),
      h("h1", { text: words[0] }),
      h("p", { class: "meta", text: restored ? `${words[1]} ${W.restored}` : words[1] }),
    ),
  );
}

// ---- Begin ----

startButton.addEventListener("click", start);
refresh().then(() => {
  if (over || !link) return startMessage(link ? "" : W.network);
  showStart();
  // The browser that pressed Start goes on where it was, as after a reload; any other only sees the start screen.
  if (link.state === "started" && link.mine) start();
});
