import { h, svg, reduced } from "./ui.js";

// GotinhaAzul's white pi. Its slot moves with the layout, even across breakpoints.
let serial = 0;
export function mount(slot, { pose = "", input, signal, still = false } = {}) {
  const gradient = "potsg" + ++serial;
  const eye = (cx, side) =>
    svg(
      "g",
      { class: "p-eye p-eye-" + side },
      svg("ellipse", { cx, cy: 88, rx: 8.5, ry: 13 }),
      svg("path", { class: "p-arc", d: `M${cx - 9} 94a9 11 0 0 1 18 0` }),
      svg("circle", { class: "p-shine", cx: cx + 3, cy: 81, r: 3.4 }),
      svg("circle", { class: "p-shine", cx: cx - 2.5, cy: 95, r: 1.7 }),
    );
  const stops = () => [
    svg("stop", { offset: "0", "stop-color": "#7FA8FF" }),
    svg("stop", { offset: ".6", "stop-color": "#C9C6FF" }),
    svg("stop", { offset: "1", "stop-color": "#FFD3B8" }),
  ];
  /** The pi sign's three parts: the head and the two legs, white. */
  const shape = (cls, paint) =>
    svg(
      "g",
      { class: cls },
      svg("rect", { class: "p-leg p-leg-l", x: 58, y: 98, width: 28, height: 64, rx: 14, fill: paint }),
      svg("path", {
        class: "p-leg p-leg-r",
        d: "M128 102V148Q128 156 136 156",
        stroke: paint,
        "stroke-width": 28,
        "stroke-linecap": "round",
        fill: "none",
      }),
      svg("rect", { x: 30, y: 56, width: 140, height: 64, rx: 32, fill: paint }),
    );
  const creature = svg(
    "svg",
    { viewBox: "0 0 200 200", "aria-hidden": "true", focusable: "false" },
    svg("defs", {}, svg("linearGradient", { id: gradient, x1: "0", y1: "0", x2: ".2", y2: "1" }, ...stops())),
    svg("rect", { class: "p-bg", width: 200, height: 200, rx: 48, fill: "url(#" + gradient + ")" }),
    svg("g", { class: "p-body" }, shape("p-white", "#fff"), svg("g", { class: "p-eyes" }, eye(82, "l"), eye(118, "r"))),
  );
  const actor = h("div.actor", { "aria-hidden": "true" }, h("span.pose", {}, creature));
  const eyes = creature.querySelector(".p-eyes");
  function center(el) {
    const r = el.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2, w: r.width, h: r.height };
  }
  /** Sparks around the creature, and a ring. */
  function sparks(count = 18) {
    if (reduced.matches) return;
    const r = center(actor);
    const box = h("div.sparks");
    actor.append(box);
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
      box.append(
        h("b", {
          style: {
            "--x": Math.cos(a) * d + "px",
            "--y": Math.sin(a) * d + "px",
            "--col": colors[i % colors.length],
            "--d": 0.1 + Math.random() * 0.25 + "s",
          },
        }),
      );
    }
    box.append(h("u", { style: { "--s": r.w * 1.05 + "px" } }));
  }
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

  const life = new AbortController();
  const listen = (node, event, fn) => node.addEventListener(event, fn, { signal: life.signal });
  let frame,
    blink,
    last = 0,
    pointer,
    x = 0,
    y = 0;
  let motion;
  const flag = (name, on) => actor.classList.toggle("is-" + name, on);
  function dispose() {
    life.abort();
    cancelAnimationFrame(frame);
    clearTimeout(blink);
    actor.remove();
  }
  signal?.addEventListener("abort", dispose, { once: true });
  if (pose) flag(pose, true);
  if (pose === "logo") actor.dataset.eyes = "happy";
  slot.append(actor);

  function track(now) {
    const r = actor.getBoundingClientRect();
    if (reduced.matches || now - last > 750 || !r.width || life.signal.aborted) {
      frame = null;
      return;
    }
    const p = input && document.activeElement === input ? caretPoint(input) : pointer;
    if (p) {
      const dx = p.x - r.left - r.width / 2,
        dy = p.y - r.top - r.height * 0.44;
      const d = Math.max(r.width * 1.1, Math.hypot(dx, dy));
      x += ((dx / d) * 9.5 - x) * 0.16;
      y += ((dy / d) * 6.5 - y) * 0.16;
      eyes.style.transform = `translate(${x}px,${y}px)`;
    }
    frame = requestAnimationFrame(track);
  }
  function wake() {
    if (reduced.matches) return;
    last = performance.now();
    frame ??= requestAnimationFrame(track);
  }
  function skip() {
    motion?.finish();
    flag("walking", false);
    flag("spin", false);
    actor.querySelector(".sparks")?.remove();
  }
  if (!still && !reduced.matches) {
    listen(window, "pointermove", (e) => {
      pointer = { x: e.clientX, y: e.clientY };
      wake();
    });
    listen(window, "keydown", skip);
    listen(window, "pointerdown", skip);
    listen(reduced, "change", () => {
      skip();
      eyes.style.transform = "";
    });
    if (input) {
      listen(document, "selectionchange", wake);
      listen(input, "input", () => {
        wake();
        actor.dataset.eyes = input.value ? "shine" : "";
        flag("typing", false);
        void actor.offsetWidth;
        flag("typing", true);
      });
    }
    blink = setTimeout(() => {
      flag("blink", true);
      blink = setTimeout(() => flag("blink", false), 130);
    }, 3000);
    wake();
  } else flag("still", true);

  return {
    dispose,
    sparks,
    flag,
    skip,
    eyes: (kind) => {
      actor.dataset.eyes = kind;
    },
    drop() {
      if (reduced.matches) return;
      const r = actor.getBoundingClientRect();
      motion = actor.animate(
        [
          { transform: `translateY(-${r.bottom}px) rotate(180deg)` },
          { transform: `translateY(-${r.top + r.height * 0.47}px) rotate(180deg)`, offset: 0.23 },
          { transform: `translateY(-${r.top + r.height * 0.47}px) rotate(190deg)`, offset: 0.38 },
          { transform: "translateY(0) rotate(360deg) scale(1.22,.78)", offset: 0.72 },
          { transform: "translateY(-9%) rotate(360deg) scale(.94,1.08)", offset: 0.86 },
          { transform: "rotate(360deg)" },
        ],
        { duration: 1220, easing: "ease-in-out" },
      );
    },
    moveFrom(point, walk = false) {
      if (reduced.matches || !point) return;
      const r = center(actor);
      flag("walking", walk);
      motion = actor.animate([{ transform: `translate(${point.x - r.x}px,${point.y - r.y}px) scale(${point.width / r.w})` }, { transform: "none" }], {
        duration: walk ? 890 : 480,
        easing: "cubic-bezier(.35,0,.2,1)",
      });
      motion.onfinish = () => flag("walking", false);
    },
  };
}

export function position(slot) {
  const r = slot.getBoundingClientRect();
  return { x: r.x + r.width / 2, y: r.y + r.height / 2, width: r.width };
}
