// A process that opens a bot's pages in its bot.sqlite, as the gateway does at its start, and adds the columns an
// earlier version did not have. It prints "opened", then "done" or the error.
import { join } from "node:path";
import { openDatabase } from "../../src/agent/agent.ts";
import { BotPages } from "../../src/pages/store.ts";
import { recordWakes } from "./wakes.ts";

const dir = process.argv[2]!;
const sql = await openDatabase(join(dir, "bot.sqlite"));
console.log("opened");
try {
  await BotPages.open({ id: "bot", dir, sql, secretsDir: join(dir, "secrets"), name: () => "Coworker", wakes: recordWakes([]), print: () => {} });
  console.log("done");
} catch (error) {
  console.log(String(error));
} finally {
  await sql.close();
}
process.exit(0);
