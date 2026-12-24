// Moves for the bot's picture in a call: material, to use, mix, change or leave. Each is a few lines that draw one
// moment: t is the time in seconds since it began, g the picture (a canvas of 1280 x 720), and pots the puppet:
//   pots({ x, y, tilt, near, tall, lookX, lookY, open, left, right, swingLeft, swingRight })   what is left out rests
//   pots.page(x, y, turn, size)   a sheet of paper; what is drawn before pots() is behind it, what comes after in front
// Meet cuts the sides off in an upright tile: what matters stays between x 370 and 910.
window.potsMoves = (() => {
  const { sin, cos, min, max, PI, floor } = Math;
  const ease = (k) => (1 - cos(PI * min(1, max(0, k)))) / 2;
  return {
    // Yes, heard.
    nod: (t, g, pots) => {
      const dip = t < 0.32 || (t > 0.55 && t < 0.87) ? 1 : 0;
      pots({ y: 46 * dip, lookY: 24 * dip, near: 1.02 });
    },
    // Looks through sheet after sheet.
    search: (t, g, pots) => {
      const k = (t % 1.3) / 1.3;
      const to = floor(t / 1.3) % 2 ? -1 : 1;
      const away = ease((k - 0.62) / 0.38);
      pots({ y: 20, tilt: 0.06 * to * away, x: 12 * to * away, lookX: 60 * to * away, lookY: 46 - 26 * away, open: 0.9 });
      pots.page(640 + 420 * to * away, 780 - 285 * ease(k / 0.3) - 90 * away, 0.05 * to + 0.7 * to * away, 0.95);
    },
    // Drags a page in from the side, pull by pull.
    pull: (t, g, pots) => {
      const pulls = floor(t / 0.8);
      const now = ease(((t % 0.8) / 0.8) * 1.8);
      const strain = sin(PI * min(1, ((t % 0.8) / 0.8) * 1.3));
      // The first pull brings its edge in, four more the rest.
      const done = pulls + now;
      const come = min(1, max(0, done - 1) / 4);
      pots.page(1460 - 350 * min(1, done) - 330 * come, 300, 0.1 - 0.06 * come, 1.9);
      pots({ near: 0.86, x: -58 - 34 * strain, tilt: 0.05 - 0.13 * strain, tall: 1 - 0.05 * strain, lookX: 62, lookY: 6, open: 1 - 0.45 * strain, left: pulls % 2 ? 20 * strain : 0, right: pulls % 2 ? 0 : 20 * strain });
    },
    // Scratches its head: this is not clear yet.
    scratch: (t, g, pots) => pots({ near: 0.95, x: 24, y: 6, tilt: -0.16, lookX: 26 + 16 * sin(t * 1.6), lookY: -24, swingLeft: 2.78 + 0.1 * sin(t * 16), left: 26 }),
    // Hello, or goodbye.
    wave: (t, g, pots) => pots({ near: 0.95, x: 18, tilt: -0.05, lookY: -4, open: 1.08, swingLeft: 2.3 + 0.26 * sin(t * 9), left: 30 }),
    // It worked.
    hop: (t, g, pots) => {
      const k = (t % 0.62) / 0.62;
      const up = t < 1.24 ? 62 * sin(PI * k) : 0;
      pots({ y: -1.15 * up, left: up, right: up, tall: t < 1.24 ? 0.94 + 0.13 * sin(PI * k) : 1, open: 1.1 });
    },
  };
})();
