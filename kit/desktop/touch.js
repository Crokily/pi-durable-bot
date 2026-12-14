// Touch on the picture, not on the controls or the display picker. Decide once per gesture: in particular, a finger
// left behind after a pinch cannot click, and a slow pan cannot turn into a drag on the computer. noVNC's built-in
// recognizer calls a movement of up to 50 CSS pixels a tap; here that's more than the height of the whole target.
const SLOP = 8;
const HOLD = 480;
const WHEEL = 40;

function geometry(touches) {
  const [a, b = a] = touches;
  return {
    x: (a.clientX + b.clientX) / 2,
    y: (a.clientY + b.clientY) / 2,
    distance: Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY),
  };
}

export function watchTouch(surface, actions) {
  let gesture = null;
  let timer;

  function cancel() {
    clearTimeout(timer);
    if (gesture?.kind === "drag") actions.release();
    if (gesture?.kind === "hold" || gesture?.kind === "drag") actions.ring(null);
    gesture = null;
  }

  function start(touches) {
    // A second finger can join a pending tap, but never an action already in progress.
    if (touches.length > 2 || (gesture && gesture.kind !== "tap")) return cancel();
    const first = geometry(touches);
    gesture = { first, last: { ...first }, count: touches.length, kind: "tap" };
    clearTimeout(timer);
    if (touches.length === 1) {
      timer = setTimeout(() => {
        gesture.kind = "hold";
        actions.ring(first);
      }, HOLD);
    }
  }

  function move(g, point) {
    const dx = point.x - g.first.x;
    const dy = point.y - g.first.y;
    const travel = Math.hypot(dx, dy);
    const spread = Math.abs(point.distance - g.first.distance);
    if (g.kind === "tap" || g.kind === "hold") {
      if (Math.max(travel, spread) < SLOP) return;
      clearTimeout(timer);
      if (g.kind === "hold") {
        // Merely resting on an item never presses the button. Wait for a deliberate movement after the ring.
        g.kind = "drag";
        actions.press(g.first);
      } else if (g.count === 1) g.kind = "slide";
      else if (spread > travel && g.first.distance > 0) g.kind = "pinch";
      else g.kind = "scroll";
    }
    if (g.kind === "scroll") {
      // A wheel notch consumes a fixed distance, not one event (which varies with the phone's refresh rate).
      for (const axis of ["x", "y"]) {
        const steps = Math.trunc((point[axis] - g.last[axis]) / WHEEL);
        const mask = axis === "x" ? (steps > 0 ? 32 : 64) : steps > 0 ? 8 : 16;
        for (let i = 0; i < Math.abs(steps); i++) actions.click(g.first, mask);
        g.last[axis] += WHEEL * steps;
      }
      return;
    }
    if (g.kind === "pinch") actions.pinch(g.last, point);
    else actions.slide(point, point.x - g.last.x, point.y - g.last.y, g.kind === "drag");
    g.last = point;
  }

  function handle(event) {
    // Own touch before it gets to noVNC, including the compatibility mouse events. A real mouse still goes to noVNC.
    event.preventDefault();
    event.stopPropagation();
    const touches = event.touches;
    if (event.type === "touchcancel" || !actions.ready()) return cancel();
    if (event.type === "touchstart") {
      if (!gesture && touches.length !== event.changedTouches.length) return;
      if ([...touches].some((finger) => !surface.contains(finger.target))) return cancel();
      return start(touches);
    }
    const g = gesture;
    if (!g) return;
    if (event.type === "touchmove") {
      if (touches.length === g.count) move(g, geometry(touches));
      return;
    }
    // Fast flicks may deliver only a touchend. Do not turn one into a click.
    if (g.count === 1 && event.changedTouches.length === 1) {
      const end = geometry(event.changedTouches);
      if (end.x !== g.last.x || end.y !== g.last.y) move(g, end);
    }
    cancel();
    if (g.kind === "tap") actions.click(g.first, g.count === 1 ? 1 : 4);
  }

  for (const name of ["touchstart", "touchmove", "touchend", "touchcancel"]) {
    surface.addEventListener(name, handle, { capture: true, passive: false });
  }
  window.addEventListener("resize", cancel);
  window.addEventListener("blur", cancel);
  document.addEventListener("visibilitychange", cancel);
  return cancel;
}
