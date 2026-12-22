// The login page with the providers of fixtures/sign-ins.ts: signs in to each twice, and notes what the page says each
// time (signed in, or asks before it replaces the sign-in). Run: LINK=<url of pots page login> verify.ts browser <id>
// journeys/sign-in-twice.ts --engines chrome. A link belongs to one browser: one link for each engine.
import type { Journey } from "../browser.ts";

export default async function ({ page, shot, note }: Journey): Promise<void> {
  const button = (name: string | RegExp) => page.getByRole("button", { name });
  await page.goto(process.env.LINK!);
  await button("Start").click();
  for (const provider of ["Outside", "Rotating"]) {
    for (const time of ["first", "again"]) {
      const name = `${provider.toLowerCase()}-${time}`;
      await button("Subscription").first().click();
      await button(new RegExp(provider)).first().click();
      if (time === "again") {
        await button("Sign in and replace").waitFor();
        await shot(`${name}-asks`);
        await button("Sign in and replace").click();
      }
      await page.getByRole("heading", { name: /^Signed in to/ }).waitFor();
      note({ step: name, page: await page.locator("section.scene").last().innerText() });
      await shot(name);
      await button("Sign in to another AI").click();
    }
  }
}
