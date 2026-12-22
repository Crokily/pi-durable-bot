// A pi extension with two providers that sign in with OAuth, for the login page, the setup page and pots login, with no
// account: "Outside" keeps one sign-in of its own, as a provider whose app is signed in on the computer, and says so the
// second time; "Rotating" gives new tokens each time. Their models answer OK.
// Run: verify.ts up <id> --extension .agents/skills/verify-pots/fixtures/sign-ins.ts
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type AuthInteraction, fauxAssistantMessage, fauxProvider, type OAuthCredential } from "@earendil-works/pi-ai";

export default function (pi: { registerProvider(provider: unknown): void }): void {
  /** How often a provider was signed in to in this run, this time too. */
  const count = (id: string): number => {
    const file = join(process.env.POTS_HOME!, `sign-ins-${id}`);
    const times = (existsSync(file) ? Number(readFileSync(file, "utf8")) : 0) + 1;
    writeFileSync(file, String(times));
    return times;
  };
  const provider = (id: string, name: string, login: (interaction: AuthInteraction) => Promise<OAuthCredential>) => {
    const faux = fauxProvider({ provider: id, models: [{ id: `${id}-model` }] });
    faux.appendResponses(Array.from({ length: 50 }, () => fauxAssistantMessage("OK")));
    pi.registerProvider({ ...faux.provider, id, name, auth: { oauth: { name, isSubscription: true, login, refresh: async (credential: OAuthCredential) => credential, toAuth: async () => ({}) } } });
  };
  const tokens = (text: string): OAuthCredential => ({ type: "oauth", access: `access-${text}`, refresh: `refresh-${text}`, expires: Number.MAX_SAFE_INTEGER });
  provider("outside", "Outside", async (interaction) => {
    if (count("outside") > 1) interaction.notify({ type: "info", message: "Outside is signed in on this computer already and keeps that sign-in." });
    return tokens("verify-outside");
  });
  provider("rotating", "Rotating", async () => tokens(`verify-rotating-${count("rotating")}`));
}
