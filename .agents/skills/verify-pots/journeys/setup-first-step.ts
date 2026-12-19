// The web installer's first step: open a setup link and press "OK, continue" (the consent). Proof: the POST's status
// and Origin, and the screen after it. Run: verify.ts browser <id> journeys/setup-first-step.ts [--width 390]
import type { Journey } from "../browser.ts";

export default async function ({ page, setupLink, shot, note }: Journey): Promise<void> {
  const link = new URL(await setupLink());
  await page.goto(link.href);
  await page.getByRole("button", { name: "OK, continue" }).waitFor();
  await shot("1-consent");
  const [response] = await Promise.all([
    page.waitForResponse((r) => r.url() === `${link.href}start` && r.request().method() === "POST"),
    page.getByRole("button", { name: "OK, continue" }).click(),
  ]);
  const origin = (await response.request().allHeaders()).origin ?? "(none)";
  const body = (await response.json().catch(() => ({}))) as Record<string, unknown>;
  note({ step: "OK, continue", status: response.status(), origin, ok: body.ok ?? false, error: body.error ?? null });
  await page.waitForTimeout(1_500);
  await shot("2-after-continue");
  if (response.status() !== 200 || body.ok !== true) throw new Error(`the first step was refused: ${response.status()}, Origin ${origin}`);
}
