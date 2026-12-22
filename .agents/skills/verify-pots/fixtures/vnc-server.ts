// A VNC server that is not the computer's own, for desktop pages: it offers the security types you name (30: Apple's,
// 2: a VNC password, 1: none) and prints its port, then each sign-in as it changes, with the login it was sent. It
// lets in who knows the password you give it. Use made-up ones: it prints what it gets.
// Run in a shell of the run, so that down stops it: node .agents/skills/verify-pots/fixtures/vnc-server.ts 30,2 [password]
import { FakeVnc } from "../../../../test/support/vnc.ts";

const [security = "1", password] = process.argv.slice(2);
const vnc = await FakeVnc.start({ security: security.split(",").map(Number), ...(password ? { password } : {}) });
console.log(JSON.stringify({ port: vnc.port }));
let before = "";
setInterval(() => {
  const now = JSON.stringify(vnc.connections.map(({ type, signedIn, login, closed }) => ({ type, signedIn, login, closed })));
  if (now !== before && vnc.connections.length) console.log(now);
  before = now;
}, 200);
