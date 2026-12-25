// A page that stands in for Google Meet, and a screen for the bot's Chrome (an Xvfb of its own), to drive a call with
// no Google account and no other people. Prints the link and the DISPLAY. In the bot's tab, `fake` makes things happen:
// fake.says(2, "..."), fake.types("Ann Lee", "..."), fake.asksToStay() (test/support/fake-meet.ts has them all).
// Run in a shell of the run, so that down stops it: node .agents/skills/verify-pots/fixtures/meet-page.ts
import { startFakeMeet, startScreen } from "../../../../test/support/fake-meet.ts";

const meet = await startFakeMeet();
const screen = await startScreen();
if (!screen) throw new Error("Xvfb is not installed: the bot's Chrome needs a screen");
console.log(JSON.stringify({ url: meet.url, ...screen.env }));
process.on("SIGTERM", () => {
  screen.stop();
  process.exit(0);
});
