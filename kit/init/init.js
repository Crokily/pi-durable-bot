/*
 * pots init --browser: the setup page's script. Scenes, in order: hello (the creature peeks in and drops down), setup
 * (what the bot gets, typed out, with a wink), provider (it walks to the side while you choose how it gets its AI, and
 * sign in), power (sparks: the model answered), name (it crouches below and watches you type), done (up again, a
 * spin). It asks what pots init asks, the AI and the name, in pots init's order and words, in the language of the
 * computer (the server sends the words). It is the white character all along; its logo tile lights up behind it only
 * at the very end.
 * It talks only to the API under its own path (see src/cli/init-web.ts) and sets only text, never HTML from text.
 */
(function () {
  "use strict";

  const base = location.pathname.replace(/[^/]*$/, "");
  const reduce = matchMedia("(prefers-reduced-motion: reduce)").matches;
  const fine = matchMedia("(pointer: fine)").matches;
  const app = document.getElementById("app");
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, reduce ? Math.min(ms, 60) : ms));
  const S = { info: null, model: null, scene: "" };
  /** A word of the page, with its {fields} filled in. */
  const t = (key, fields = {}) => String(S.info?.words?.[key] ?? key).replace(/\{(\w+)\}/g, (all, field) => (field in fields ? String(fields[field]) : all));

  async function api(route, body) {
    const response = await fetch(base + "api/" + route, body === undefined ? {} : { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const json = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(json.error || response.statusText || response.status + "");
    return json;
  }

  /** An element: h("button.btn.ghost", { onclick }, "text", child…). Text is always text. */
  function h(spec, attrs, ...children) {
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
    for (const child of children.flat()) if (child !== undefined && child !== null && child !== false) el.append(child instanceof Node ? child : String(child));
    return el;
  }

  /* ------------------------------------------------------------------ */
  /* The creature: the pi sign that is also a small creature (pots.sh)   */
  /* ------------------------------------------------------------------ */

  const SVG_NS = "http://www.w3.org/2000/svg";
  function svg(tag, attrs, ...children) {
    const el = document.createElementNS(SVG_NS, tag);
    for (const [key, value] of Object.entries(attrs || {})) el.setAttribute(key, value);
    for (const child of children) el.append(child);
    return el;
  }
  const eye = (cx, side) =>
    svg(
      "g",
      { class: "p-eye p-eye-" + side },
      svg("ellipse", { cx, cy: 88, rx: 8.5, ry: 13 }),
      svg("path", { class: "p-arc", d: `M${cx - 9} 94a9 11 0 0 1 18 0` }),
      svg("circle", { class: "p-shine", cx: cx + 3, cy: 81, r: 3.4 }),
      svg("circle", { class: "p-shine", cx: cx - 2.5, cy: 95, r: 1.7 }),
    );
  const stops = () => [svg("stop", { offset: "0", "stop-color": "#7FA8FF" }), svg("stop", { offset: ".6", "stop-color": "#C9C6FF" }), svg("stop", { offset: "1", "stop-color": "#FFD3B8" })];
  /** The pi sign's three parts: the head and the two legs, white. */
  const shape = (cls, paint) =>
    svg(
      "g",
      { class: cls },
      svg("rect", { class: "p-leg p-leg-l", x: 58, y: 98, width: 28, height: 64, rx: 14, fill: paint }),
      svg("path", { class: "p-leg p-leg-r", d: "M128 102V148Q128 156 136 156", stroke: paint, "stroke-width": 28, "stroke-linecap": "round", fill: "none" }),
      svg("rect", { x: 30, y: 56, width: 140, height: 64, rx: 32, fill: paint }),
    );
  const creature = svg(
    "svg",
    { viewBox: "0 0 200 200", "aria-hidden": "true", focusable: "false" },
    svg(
      "defs",
      {},
      svg("linearGradient", { id: "potsg", x1: "0", y1: "0", x2: ".2", y2: "1" }, ...stops()),
    ),
    svg("rect", { class: "p-bg", width: 200, height: 200, rx: 48, fill: "url(#potsg)" }),
    svg("g", { class: "p-body" }, shape("p-white", "#fff"), svg("g", { class: "p-eyes" }, eye(82, "l"), eye(118, "r"))),
  );
  const actor = h("div.actor", { "aria-hidden": "true" }, h("span.pose", {}, creature));
  document.body.append(actor);
  const eyes = creature.querySelector(".p-eyes");

  const C = { slot: null, look: null, lx: 0, ly: 0, wx: 0, wy: 0, wt: 0 };
  const pointer = { x: 0, y: 0, t: -1e9 };
  addEventListener("pointermove", (e) => Object.assign(pointer, { x: e.clientX, y: e.clientY, t: performance.now() }), { passive: true });

  function setEyes(kind) {
    if (kind) actor.dataset.eyes = kind;
    else delete actor.dataset.eyes;
  }
  function flag(name, on = true) {
    actor.classList.toggle(name, on);
  }
  function center(el) {
    const r = el.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2, w: r.width, h: r.height };
  }
  /** Put the creature where a slot is, in the slot's size. now: without moving there. */
  function placeAt(slot, now) {
    C.slot = slot;
    if (!slot) return;
    const r = center(slot);
    if (now) flag("is-placed-now");
    actor.style.left = r.x + "px";
    actor.style.top = r.y + "px";
    actor.style.width = r.w + "px";
    if (now) {
      void actor.offsetWidth;
      flag("is-placed-now", false);
    }
  }
  function placeXY(x, y, w, now) {
    C.slot = null;
    if (now) flag("is-placed-now");
    actor.style.left = x + "px";
    actor.style.top = y + "px";
    if (w) actor.style.width = w + "px";
    if (now) {
      void actor.offsetWidth;
      flag("is-placed-now", false);
    }
  }
  addEventListener("resize", () => {
    if (C.slot && C.slot.isConnected) placeAt(C.slot, true);
  });
  // Text that appears or wraps moves the slot, and so does scrolling: the creature follows it.
  const follow = new ResizeObserver(() => {
    if (C.slot && C.slot.isConnected) placeAt(C.slot);
  });
  let scrolled = 0;
  addEventListener(
    "scroll",
    () => {
      cancelAnimationFrame(scrolled);
      scrolled = requestAnimationFrame(() => C.slot && C.slot.isConnected && placeAt(C.slot, true));
    },
    { passive: true },
  );

  const lerp = (a, b, t) => a + (b - a) * t;
  function frame(now) {
    const r = actor.getBoundingClientRect();
    if (r.width) {
      let p = C.look ? C.look() : null;
      if (!p && fine && now - pointer.t < 3000) p = pointer;
      let tx, ty;
      if (p) {
        const dx = p.x - (r.left + r.width / 2);
        const dy = p.y - (r.top + r.height * 0.44);
        const dist = Math.hypot(dx, dy) || 1;
        const k = Math.min(1, dist / (r.width * 1.1));
        tx = (dx / dist) * 9.5 * k;
        ty = (dy / dist) * 6.5 * k;
      } else {
        if (now > C.wt) {
          C.wx = (Math.random() * 2 - 1) * 7;
          C.wy = (Math.random() * 2 - 1) * 3.5;
          C.wt = now + 1100 + Math.random() * 2600;
        }
        tx = C.wx;
        ty = C.wy;
      }
      C.lx = lerp(C.lx, tx, 0.16);
      C.ly = lerp(C.ly, ty, 0.16);
      eyes.style.transform = `translate(${C.lx.toFixed(2)}px,${C.ly.toFixed(2)}px)`;
    }
    requestAnimationFrame(frame);
  }
  requestAnimationFrame(frame);
  if (!reduce) {
    setInterval(() => {
      if (document.hidden || Math.random() > 0.14 || actor.dataset.eyes === "happy") return;
      flag("is-blink");
      setTimeout(() => flag("is-blink", false), 130);
    }, 520);
  }

  async function wink() {
    flag("is-wink");
    await wait(520);
    flag("is-wink", false);
  }

  /** Sparks around the creature, and a ring. */
  function sparks(count = 18) {
    if (reduce) return;
    const r = C.slot && C.slot.isConnected ? center(C.slot) : center(actor);
    const box = h("div.sparks", { style: { left: r.x + "px", top: r.y + "px" } });
    const colors = ["#FFD86B", "#FFFFFF", "#7FA8FF", "#FFD3B8", "#FFD86B"];
    for (let i = 0; i < count; i++) {
      const a = (360 / count) * i + Math.random() * 14;
      box.append(
        h("i", {
          style: {
            "--a": a + "deg",
            "--r0": r.w * 0.42 + "px",
            "--r1": r.w * (0.75 + Math.random() * 0.35) + "px",
            "--w": 10 + Math.random() * 16 + "px",
            "--col": colors[i % colors.length],
            "--d": Math.random() * 0.12 + "s",
          },
        }),
      );
    }
    for (let i = 0; i < 10; i++) {
      const a = Math.random() * Math.PI * 2;
      const d = r.w * (0.6 + Math.random() * 0.5);
      box.append(h("b", { style: { "--x": Math.cos(a) * d + "px", "--y": Math.sin(a) * d + "px", "--col": colors[i % colors.length], "--d": 0.1 + Math.random() * 0.25 + "s" } }));
    }
    box.append(h("u", { style: { "--s": r.w * 1.05 + "px" } }));
    document.body.append(box);
    setTimeout(() => box.remove(), 1600);
  }

  /* ------------------------------------------------------------------ */
  /* Scenes                                                              */
  /* ------------------------------------------------------------------ */

  async function show(scene, content) {
    const old = app.firstElementChild;
    if (old && !reduce) {
      old.classList.add("is-leaving");
      await wait(240);
    }
    S.scene = scene;
    document.body.dataset.scene = scene;
    app.replaceChildren(content);
    follow.disconnect();
    follow.observe(app);
    for (const child of content.children) follow.observe(child);
    await new Promise(requestAnimationFrame);
    return content;
  }

  /** Type a text into an element, a letter at a time, with a caret. */
  async function type(el, text, speed = 55) {
    const caret = h("span.caret", { "aria-hidden": "true" });
    const words = h("span", {});
    el.replaceChildren(words, caret);
    el.setAttribute("aria-label", text);
    if (reduce) words.textContent = text;
    else
      for (let i = 1; i <= text.length; i++) {
        words.textContent = text.slice(0, i);
        await wait(text[i - 1] === "." || text[i - 1] === "," ? speed * 5 : speed + Math.random() * 40);
      }
    caret.classList.add("is-done");
  }

  function failBox(error) {
    return h("p.error", { role: "alert" }, error instanceof Error ? error.message : String(error));
  }

  // 1. Hello: it hangs in from the top, upside down with its legs out of sight, looks around, then flips as it drops.
  async function hello() {
    const slot = h("div.slot", {});
    await show("hello", h("section.scene.scene-hello", {}, h("h1.vh", {}, t("title")), slot));
    const size = Math.min(170, innerWidth * 0.36);
    flag("is-upside");
    placeXY(innerWidth / 2, -size, size, true);
    await wait(250);
    flag("is-peek");
    placeXY(innerWidth / 2, size * 0.04);
    setEyes("wide");
    await wait(700);
    flag("is-peek", false);
    // Upside down, its eyes look the other way round.
    C.look = () => ({ x: innerWidth, y: 0 });
    await wait(650);
    C.look = () => ({ x: 0, y: 0 });
    await wait(650);
    C.look = null;
    setEyes("");
    await wait(350);
    flag("is-upside", false);
    flag("is-falling");
    placeAt(slot);
    await wait(620);
    flag("is-falling", false);
    flag("is-land");
    C.look = null;
    await wait(650);
    flag("is-land", false);
    await wait(250);
    setup();
  }

  // 2. Let's set you up: what the bot gets, then on.
  async function setup() {
    const title = h("h1.title", {});
    const slot = h("div.slot", {});
    const later = h("div.later.is-waiting", {});
    await show("setup", h("section.scene.scene-setup", {}, title, slot, later));
    placeAt(slot);
    await type(title, t("setUp"));
    await wait(160);
    await wink();
    const info = S.info;
    // pots init's question: the bot gets full control of this computer. The button is the answer.
    later.append(
      h("p.lead", {}, t("permission")),
      ...(t("otherBots") ? [h("p.note", {}, t("otherBots"))] : []),
      h("div.row", {}, h("button.btn", { type: "button", onclick: () => (info.given.model ? tryGiven() : provider()) }, t("go"))),
    );
    later.classList.remove("is-waiting");
    later.querySelector(".btn").focus({ preventScroll: true });
  }

  // 3. Choose a provider: the creature walks to the side.
  const HUES = [
    ["#7FA8FF", "#C9C6FF", "#FFD3B8"],
    ["#5CD2B4", "#B2EBD1", "#FFF0B5"],
    ["#FF96AD", "#FFC2BE", "#FFE4B0"],
    ["#9C84FF", "#D5B5FF", "#FFC6DD"],
    ["#FFBB57", "#FFDB99", "#FFD3B8"],
  ];
  /** Each provider's icon in kit/init/icons (Lobe Icons, MIT), by pi's provider ID. */
  const ICONS = {
    anthropic: "claude-color",
    "github-copilot": "githubcopilot",
    "kimi-coding": "kimi-color",
    meta: "meta-color",
    openai: "openai",
    "openai-codex": "openai",
    openrouter: "openrouter-color",
    xai: "grok",
    "+pi-agy": "antigravity-color",
    agy: "antigravity-color",
    "amazon-bedrock": "bedrock-color",
    "ant-ling": "ling-color",
    azure: "azure-color",
    baseten: "baseten",
    cerebras: "cerebras-color",
    "cloudflare-ai-gateway": "cloudflare-color",
    "cloudflare-workers-ai": "cloudflare-color",
    deepseek: "deepseek-color",
    fireworks: "fireworks-color",
    google: "gemini-color",
    "google-vertex": "googlecloud-color",
    groq: "groq",
    huggingface: "huggingface-color",
    minimax: "minimax-color",
    "minimax-cn": "minimax-color",
    mistral: "mistral-color",
    moonshotai: "moonshot",
    "moonshotai-cn": "moonshot",
    nvidia: "nvidia-color",
    opencode: "opencode",
    "opencode-go": "opencode",
    together: "together-color",
    typesafe: "typesafeai",
    "vercel-ai-gateway": "vercel",
    zai: "zai",
    "zai-coding-cn": "zai",
    ollama: "ollama",
    lmstudio: "lmstudio",
    local: "vllm-color",
  };
  const iconOf = (id) => ICONS[id] || (/^qwen/.test(id) ? "qwen-color" : /^xiaomi/.test(id) ? "xiaomimimo" : undefined);
  const GLYPHS = {
    key: "M14.5 3a6.5 6.5 0 0 0-6.3 8.2L3 16.4V21h4.6v-2.3h2.3v-2.3h2.3l1.5-1.5A6.5 6.5 0 1 0 14.5 3zm1.8 6.4a1.7 1.7 0 1 1 0-3.4 1.7 1.7 0 0 1 0 3.4z",
    local: "M3 5.5A2.5 2.5 0 0 1 5.5 3h13A2.5 2.5 0 0 1 21 5.5v9a2.5 2.5 0 0 1-2.5 2.5H14l.6 2H17v2H7v-2h2.4l.6-2H5.5A2.5 2.5 0 0 1 3 14.5zm2.5-.5a.5.5 0 0 0-.5.5v9c0 .3.2.5.5.5h13c.3 0 .5-.2.5-.5v-9a.5.5 0 0 0-.5-.5z",
    ready: "M9.6 16.2 5.4 12l-1.4 1.4 5.6 5.6 12-12-1.4-1.4z",
    more: "M11 5h2v6h6v2h-6v6h-2v-6H5v-2h6z",
  };
  /** A provider's icon on a small white tile, or a glyph, or its first letter. */
  function logo(i, id, name, glyph) {
    const hue = HUES[i % HUES.length];
    const file = id && iconOf(id);
    if (file) return h("span.logo", {}, h("img", { src: `../kit/init/icons/${file}.svg`, alt: "", width: "22", height: "22", decoding: "async" }));
    if (glyph) return h("span.logo.glyph", {}, svg("svg", { viewBox: "0 0 24 24", width: "20", height: "20", fill: "currentColor", "aria-hidden": "true" }, svg("path", { d: GLYPHS[glyph] })));
    const letter = (name.match(/[A-Za-z0-9]/) || ["•"])[0].toUpperCase();
    return h("span.mono", { style: { "--a": hue[0], "--b": hue[1], "--c": hue[2] } }, letter);
  }
  function split(name) {
    const m = /^(.*?)\s*\((.+)\)\s*$/.exec(name);
    return m ? [m[1], m[2]] : [name, ""];
  }
  function tile(i, name, sub, tag, onclick, id, glyph) {
    return h(
      "button.tile",
      { type: "button", onclick, style: { "--i": String(i) } },
      logo(i, id, name, glyph),
      h("span.what", {}, h("b", {}, name, tag ? h("span.tag", {}, tag) : null), sub ? h("small", {}, sub) : null),
    );
  }

  let panelHost = null;
  let loginRun = 0;

  async function provider(error) {
    const head = h("div.head", {}, h("h1.title.small", {}, t("whichAI")), h("p.lead", {}, t("lead")));
    const sideSlot = h("div.slot", {});
    const phoneSlot = h("div.slot.phone-slot", {});
    panelHost = h("div.host", {});
    const wasHere = S.scene === "provider";
    await show("provider", h("section.scene.scene-provider", {}, h("div.side", {}, sideSlot), head, panelHost, phoneSlot));
    flow.back = (failed) => grid(failed);
    flow.signedIn = (id) => modelList(id);
    const slot = getComputedStyle(sideSlot.parentElement).display === "none" ? phoneSlot : sideSlot;
    if (!wasHere) walkTo(slot);
    else placeAt(slot);
    C.look = () => center(panelHost);
    grid(error);
  }

  function grid(error) {
    const info = S.info;
    const tiles = [];
    let i = 0;
    // pots init's list, in its order: what pi can use already, the subscriptions most people pay for, the others, a
    // key, a local server.
    const ai = info.ai;
    for (const item of ai.ready) {
      const [name, sub] = split(item.title);
      tiles.push(tile(i++, name, sub, t("ready"), () => modelList(item.id), item.id));
    }
    for (const item of ai.subscriptions) {
      const [name, sub] = split(item.title);
      tiles.push(tile(i++, name, item.description || sub || t("yourSubscription"), null, () => login(item.id, "oauth", item.title), item.id));
    }
    if (ai.more.length) tiles.push(tile(i++, t("more"), t("moreAbout"), null, () => moreList(), null, "more"));
    tiles.push(tile(i++, t("apiKey"), t("apiKeyAbout"), null, () => keyList(), null, "key"));
    tiles.push(tile(i++, t("local"), t("localAbout"), null, () => local(), null, "local"));
    panelHost.replaceChildren(h("div.tiles", {}, tiles), ...(error ? [failBox(error)] : []));
  }

  function panel(title, back, ...children) {
    const el = h("div.panel", {}, back ? h("button.back", { type: "button", onclick: back }, `← ${t("back")}`) : null, title ? h("h2", {}, title) : null, ...children);
    panelHost.replaceChildren(el);
    return el;
  }

  const keyList = () => providerList(S.info.ai.apiKey, "api_key", t("whichProvider"), t("keyNote"));
  const moreList = () => providerList(S.info.ai.more, "oauth", t("whichOne"));

  function providerList(items, way, title, note) {
    const search = h("input.input.search", { type: "search", placeholder: t("search"), "aria-label": t("search"), autocomplete: "off" });
    const list = h("div.list", {});
    const draw = () => {
      const q = search.value.trim().toLowerCase();
      const shown = items.filter((item) => !q || item.title.toLowerCase().includes(q) || item.id.includes(q));
      list.replaceChildren(...(shown.length ? shown.map((item, i) => h("button.item", { type: "button", onclick: () => login(item.id, way, item.title) }, logo(i, item.id, item.title), h("span.what.grow", {}, h("b", {}, item.title), h("small", {}, item.description || item.id)), h("span", { "aria-hidden": "true" }, "→"))) : [h("p.note", {}, t("noMatch"))]));
    };
    search.addEventListener("input", draw);
    draw();
    panel(title, () => grid(), note ? h("p.note", {}, note) : null, items.length > 8 ? search : null, list);
    search.focus();
  }

  // Signing in: pi's own login, its questions and links shown here.
  /** Where a login goes back to, and on to when it worked: the provider grid, and the models. */
  const flow = { back: () => grid(), signedIn: (provider) => modelList(provider) };

  async function login(id, way, name) {
    const run = ++loginRun;
    const events = h("div.events", {});
    const ask = h("div.ask", {});
    const status = h("div.status", {});
    const cancel = h("button.btn.quiet", { type: "button", onclick: async () => {
      loginRun++;
      await api("cancel", {}).catch(() => undefined);
      flow.back();
    } }, t("cancel"));
    const head = h("div.panel-head", {}, logo(0, id, name), h("h2", {}, way === "api_key" ? t("key", { name }) : t("signIn", { name: split(name)[0] })));
    panel(null, null, head, events, ask, status, h("div.row", {}, cancel));
    setEyes("");
    let state;
    try {
      state = await api("login", { provider: id, way });
    } catch (error) {
      return flow.back(error);
    }
    let asked = "";
    for (;;) {
      if (run !== loginRun) return;
      drawEvents(events, state.events);
      if ((state.question?.id || "") !== asked) {
        asked = state.question?.id || "";
        drawQuestion(ask, state.question, run);
      }
      if (state.status === "done") {
        status.replaceChildren(h("p.ok", {}, t("signInDone")));
        await wait(500);
        return flow.signedIn(state.provider);
      }
      if (state.status === "failed" || state.status === "cancelled") {
        status.replaceChildren(failBox(state.status === "cancelled" ? t("cancelled") : t("signInFailed", { error: state.error || "?" })));
        ask.replaceChildren();
        cancel.textContent = t("back");
        cancel.onclick = () => flow.back();
        cancel.parentElement.prepend(h("button.btn.ghost", { type: "button", onclick: () => login(id, way, name) }, t("tryAgain")));
        return;
      }
      status.replaceChildren(state.question ? "" : h("p.progress", {}, h("span.dots", { "aria-hidden": "true" }, h("i"), h("i"), h("i")), t("waiting")));
      try {
        state = await api(`login?after=${state.v}`);
      } catch (error) {
        if (run !== loginRun) return;
        status.replaceChildren(failBox(error));
        await wait(1500);
      }
    }
  }

  function host(url) {
    try {
      return new URL(url).host;
    } catch {
      return url;
    }
  }

  function drawEvents(box, events) {
    box.replaceChildren(
      ...events.map((event) => {
        if (event.type === "auth_url")
          return h(
            "div.event",
            {},
            event.instructions ? h("p", {}, event.instructions) : h("p", {}, t("signInHint")),
            h("div.row", { style: { "justify-content": "flex-start" } }, h("a.btn", { href: event.url, target: "_blank", rel: "noopener noreferrer" }, `${t("openSignIn")} ↗`)),
          );
        if (event.type === "device_code") {
          const copy = h("button.btn.ghost", { type: "button", onclick: async () => {
            try {
              await navigator.clipboard.writeText(event.userCode);
              copy.textContent = t("copied");
            } catch {
              copy.textContent = t("copyFailed");
            }
          } }, t("copy"));
          return h(
            "div.event",
            {},
            h("p", {}, t("enterCode", { host: host(event.verificationUri) })),
            h("div.code", {}, event.userCode),
            h("div.row", { style: { "justify-content": "flex-start" } }, copy, h("a.btn", { href: event.verificationUri, target: "_blank", rel: "noopener noreferrer" }, `${t("open", { host: host(event.verificationUri) })} ↗`)),
          );
        }
        if (event.type === "info")
          return h("div.event", {}, h("p", {}, event.message), ...(event.links || []).map((link) => h("a", { href: link.url, target: "_blank", rel: "noopener noreferrer" }, link.label || link.url)));
        return h("p.progress", {}, event.message);
      }),
    );
  }

  function drawQuestion(box, question, run) {
    if (!question) return box.replaceChildren();
    const error = h("p.error", { role: "alert" });
    const answer = async (value) => {
      error.textContent = "";
      try {
        await api("answer", { question: question.id, value });
      } catch (e) {
        if (run === loginRun) error.textContent = e.message;
      }
    };
    if (question.type === "select") {
      box.replaceChildren(
        h(
          "div.events",
          {},
          h("p", {}, question.message),
          h("div.list", {}, ...question.options.map((option) => h("button.item", { type: "button", onclick: () => answer(option.id) }, h("span.what", {}, h("b", {}, option.label), option.description ? h("small", {}, option.description) : null), option.recommended ? h("span.tag.good", {}, t("worksHere")) : null))),
          question.hidden?.length ? h("p.note", {}, t("notOffered", { ways: question.hidden.join(", ") })) : null,
          error,
        ),
      );
      return;
    }
    const input = h("input.input", {
      type: question.type === "secret" ? "password" : "text",
      placeholder: question.placeholder || (question.type === "manual_code" ? t("pastePlaceholder") : ""),
      autocomplete: "off",
      spellcheck: "false",
      "aria-label": question.message,
    });
    const form = h(
      "form.events",
      { onsubmit: (e) => {
        e.preventDefault();
        if (question.type !== "text" && !input.value.trim()) return (error.textContent = t("empty"));
        answer(input.value);
      } },
      h("label.field", {}, question.message, input),
      question.type === "manual_code" ? h("p.note", {}, t("pasteHint")) : null,
      h("div.row", { style: { "justify-content": "flex-start" } }, h("button.btn", { type: "submit" }, t("continue"))),
      error,
    );
    box.replaceChildren(form);
    input.focus();
  }

  // The models a login gives: the chosen one is tried first.
  async function modelList(providerId) {
    const list = h("div.list", {}, h("p.progress", {}, h("span.dots", {}, h("i"), h("i"), h("i")), t("looking")));
    panel(t("whichModel"), () => grid(), h("p.note", {}, t("modelNote")), list);
    let models;
    try {
      models = (await api("models", providerId ? { provider: providerId } : {})).models;
    } catch (error) {
      return list.replaceChildren(failBox(error));
    }
    if (!models.length) return list.replaceChildren(h("p.note", {}, t("noModel")));
    let busy = false;
    list.replaceChildren(
      ...models.map((model) => {
        const small = h("small", {}, model.name && model.name !== model.ref ? model.name : "");
        const item = h(
          "button.item",
          { type: "button", onclick: async () => {
            if (busy || item.classList.contains("is-bad")) return;
            busy = true;
            item.classList.add("is-trying");
            small.textContent = t("trying", { model: model.ref });
            const ok = await tryModel(model.ref, (error) => {
              item.classList.remove("is-trying");
              item.classList.add("is-bad");
              small.textContent = error;
            });
            busy = false;
            if (!ok) return;
          } },
          h("span.what", {}, h("b", {}, model.ref), small),
          model.recommended ? h("span.tag.good", {}, t("recommended")) : null,
        );
        return item;
      }),
    );
  }

  /** Ask the model for a word; on to the sparks when it answers. */
  async function tryModel(ref, onError) {
    flag("is-thinking");
    setEyes("narrow");
    try {
      const result = await api("try", { model: ref });
      if (!result.ok) {
        onError(result.error);
        return false;
      }
      S.model = result.model;
      power();
      return true;
    } catch (error) {
      onError(error.message);
      return false;
    } finally {
      flag("is-thinking", false);
      setEyes("");
    }
  }

  async function tryGiven() {
    const model = S.info.given.model;
    const status = h("p.status-line", {}, t("trying", { model }));
    const slot = h("div.slot", {});
    await show("trying", h("section.scene", {}, h("h1.vh", {}, t("trying", { model })), slot, status));
    placeAt(slot);
    const ok = await tryModel(model, (error) => provider(`${model}: ${error}`));
    if (!ok) return;
  }

  // A local or OpenAI-compatible server, added to pi's models.json.
  function local() {
    const servers = S.info.ai.local;
    let server = servers[0];
    const url = h("input.input", { type: "url", value: server.baseUrl, spellcheck: "false", autocomplete: "off" });
    const key = h("input.input", { type: "text", placeholder: "none", spellcheck: "false", autocomplete: "off" });
    const chips = h(
      "div.chips",
      { role: "group", "aria-label": t("whichServer") },
      ...servers.map((item, i) =>
        h("button.chip", { type: "button", "aria-pressed": i === 0 ? "true" : "false", onclick: (e) => {
          server = item;
          url.value = item.baseUrl;
          for (const chip of chips.children) chip.setAttribute("aria-pressed", chip === e.currentTarget ? "true" : "false");
        } }, logo(i, item.id, item.title), item.title),
      ),
    );
    const found = h("div.events", {});
    const error = h("div", {});
    const find = h("button.btn", { type: "button", onclick: async () => {
      error.replaceChildren();
      find.disabled = true;
      find.textContent = t("looking");
      try {
        const { models } = await api("local", { server: server.id, baseUrl: url.value, apiKey: key.value });
        pick(models);
      } catch (e) {
        error.replaceChildren(failBox(e));
      } finally {
        find.disabled = false;
        find.textContent = t("findModels");
      }
    } }, t("findModels"));
    function pick(models) {
      const id = h("input.input", { type: "text", spellcheck: "false", autocomplete: "off" });
      const ctx = h("input.input", { type: "number", min: "8192", step: "1024", value: "32768", "aria-label": t("contextWindow") });
      const add = h("button.btn", { type: "button", onclick: async () => {
        const modelId = id.value.trim();
        if (!modelId) return error.replaceChildren(failBox(t("giveModelId")));
        error.replaceChildren();
        add.disabled = true;
        add.textContent = t("trying", { model: modelId });
        flag("is-thinking");
        setEyes("narrow");
        try {
          const result = await api("local", { server: server.id, baseUrl: url.value, apiKey: key.value, modelId, contextWindow: Number(ctx.value) });
          if (result.ok) {
            S.model = result.model;
            return power();
          }
          error.replaceChildren(failBox(result.error));
        } catch (e) {
          error.replaceChildren(failBox(e));
        } finally {
          flag("is-thinking", false);
          setEyes("");
          add.disabled = false;
          add.textContent = t("addAndTry");
        }
      } }, t("addAndTry"));
      found.replaceChildren(
        models.length
          ? h("div.chips", { role: "group", "aria-label": t("modelId") }, ...models.map((m) => h("button.chip", { type: "button", onclick: (e) => {
              id.value = m;
              for (const chip of e.currentTarget.parentElement.children) chip.setAttribute("aria-pressed", chip === e.currentTarget ? "true" : "false");
            } }, m)))
          : h("p.note", {}, t("noModelList", { url: url.value })),
        h("label.field", {}, t("modelId"), id),
        h("label.field", {}, t("contextWindow"), ctx),
        h("div.row", { style: { "justify-content": "flex-start" } }, add),
      );
      if (models.length === 1) id.value = models[0];
    }
    panel(t("local"), () => grid(), h("p.note", {}, t("localAbout")), chips, h("label.field", {}, t("baseUrl"), url), h("label.field", {}, t("serverKey"), key), h("div.row", { style: { "justify-content": "flex-start" } }, find), found, error);
  }

  // 4. Powered up: sparks.
  async function power() {
    loginRun++;
    const slot = h("div.slot", {});
    const [before, after = ""] = t("thinkingWith").split("{model}");
    const caption = h("p.lead", { style: { opacity: "0" } }, before, h("b", {}, S.model), after);
    await show("power", h("section.scene", {}, h("h1.vh", {}, t("thinkingWith", { model: S.model })), slot, caption));
    C.look = null;
    walkTo(slot);
    await wait(1450);
    flag("is-charging");
    setEyes("narrow");
    sparks(12);
    await wait(420);
    sparks(22);
    await wait(380);
    flag("is-charging", false);
    flag("is-powered");
    setEyes("wide");
    sparks(26);
    caption.style.transition = "opacity .5s";
    caption.style.opacity = "1";
    await wait(1700);
    flag("is-powered", false);
    setEyes("");
    name();
  }

  /** Walk bare to a slot: the tile goes out first. */
  function walkTo(slot, ms = 1300) {
    flag("is-logo", false);
    flag("is-walking");
    placeAt(slot);
    setTimeout(() => flag("is-walking", false), reduce ? 0 : ms);
  }

  // 5. Give it a name: it crouches below and follows the cursor, then the letters.
  let measure;
  function caretPoint(input) {
    measure ||= document.createElement("canvas").getContext("2d");
    const style = getComputedStyle(input);
    measure.font = `${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
    const r = input.getBoundingClientRect();
    const width = Math.min(measure.measureText(input.value.slice(0, input.selectionStart ?? input.value.length)).width, r.width - 32);
    const full = Math.min(measure.measureText(input.value).width, r.width - 32);
    return { x: r.left + r.width / 2 - full / 2 + width, y: r.top + r.height / 2 };
  }

  async function name(error) {
    const given = S.info.given;
    const input = h("input.input.name-input", { type: "text", maxLength: 80, placeholder: "Pots", value: S.name || given.name || "", autocomplete: "off", spellcheck: "false", "aria-label": t("whatName") });
    const go = h("button.btn", { type: "submit" }, sparkIcon(), t("bring"));
    const status = h("div.status-line", { role: "status" }, error ? failBox(error) : "");
    const form = h("form", { onsubmit: (e) => {
      e.preventDefault();
      S.name = input.value.trim();
      if (!S.name) return;
      create(go, status, [input]);
    } }, input, h("div.row", {}, go), status);
    const slot = h("div.crouch-slot", {});
    await show("name", h("section.scene.scene-name", {}, h("h1.title.small", {}, t("stepName")), form, slot));
    flag("is-logo", false);
    flag("is-crouch");
    placeAt(slot);
    let typingAt = -1e9;
    let nod;
    const typed = () => {
      typingAt = performance.now();
      setEyes(input.value.trim() ? "shine" : "");
      go.disabled = !input.value.trim();
      flag("is-typing", false);
      void actor.offsetWidth;
      flag("is-typing");
      clearTimeout(nod);
      nod = setTimeout(() => flag("is-typing", false), 260);
    };
    input.addEventListener("input", typed);
    input.addEventListener("keyup", () => (typingAt = performance.now()));
    // The cursor, until the typing starts; then the letters, while it lasts.
    C.look = () => (performance.now() - typingAt < 2500 && document.activeElement === input ? caretPoint(input) : null);
    go.disabled = !input.value.trim();
    if (input.value.trim()) setEyes("shine");
    input.focus();
  }

  function sparkIcon() {
    return svg("svg", { width: "16", height: "16", viewBox: "0 0 24 24", fill: "currentColor", "aria-hidden": "true" }, svg("path", { d: "M12 2l2.2 6.6L21 11l-6.8 2.4L12 20l-2.2-6.6L3 11l6.8-2.4z" }));
  }

  async function create(go, status, fields = []) {
    const label = go.lastChild.textContent;
    const lock = (on) => {
      go.disabled = on;
      for (const field of fields) field.disabled = on;
    };
    lock(true);
    go.lastChild.textContent = t("waking", { name: S.name });
    status.replaceChildren(h("p.progress", { style: { "justify-content": "center" } }, h("span.dots", {}, h("i"), h("i"), h("i")), t("making")));
    C.look = null;
    setEyes("narrow");
    try {
      const result = await api("create", { name: S.name, model: S.model });
      if (!result.ok) throw new Error(result.error);
      done(result);
    } catch (error) {
      setEyes("");
      lock(false);
      go.lastChild.textContent = label;
      status.replaceChildren(failBox(error));
    }
  }

  // 6. All done: up again, a little spin, and the logo.
  async function done(made) {
    const slot = h("div.slot", {});
    const later = h("div.later.is-waiting", {});
    await show("done", h("section.scene", {}, h("h1.title.small", {}, t("done")), slot, later));
    flag("is-crouch", false);
    flag("is-typing", false);
    flag("is-logo", false);
    flag("is-rising");
    flag("is-spin");
    setEyes("happy");
    C.look = null;
    placeAt(slot);
    setTimeout(() => {
      flag("is-logo");
      sparks(16);
    }, reduce ? 0 : 1250);
    await wait(1500);
    flag("is-rising", false);
    flag("is-spin", false);
    // What pots init says after it made the bot: where it says hello, and how to talk to it.
    later.append(h("p.lead", {}, made.next));
    later.classList.remove("is-waiting");
    await wait(1600);
    setEyes("");
  }

  /* ------------------------------------------------------------------ */

  async function boot() {
    try {
      S.info = await api("state");
    } catch (error) {
      app.replaceChildren(h("section.scene", {}, h("h1.title.small", {}, t("ended")), h("p.lead", {}, t("endedText")), failBox(error)));
      return;
    }
    if (S.info.done) return done(S.info.done);
    hello();
  }
  boot();
})();
