// A process that opens a bot.sqlite and adds the missing columns of table t, as a gateway or a command opening the same
// file would. It prints "opened", then "done" or the error.
import { openDatabase } from "../../src/agent/agent.ts";
import { addMissingColumns } from "../../src/core/sql.ts";

const sql = await openDatabase(process.argv[2]!);
console.log("opened");
try {
  await addMissingColumns(sql, [["t", "x", "TEXT"], ["t", "y", "INTEGER NOT NULL DEFAULT 0"]]);
  console.log("done");
} catch (error) {
  console.log(String(error));
} finally {
  await sql.close();
}
