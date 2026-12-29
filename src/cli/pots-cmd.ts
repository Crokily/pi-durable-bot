import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { potsCmd } from "../windows/pots-cmd.ts";

const [bin, node, entry] = process.argv.slice(2) as [string, string, string];
writeFileSync(join(bin, "pots.cmd"), potsCmd(bin, node, entry));
