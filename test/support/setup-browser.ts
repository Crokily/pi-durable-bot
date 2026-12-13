// The person's browser on the setup page, for a test of pots init: it opens the link that pots init opened (through
// its redirect file in POTS_HOME/setup), agrees, tries the model and makes the bot. Prints what it did.
import { readdirSync, readFileSync } from "node:fs";
import { request } from "node:http";
import { join } from "node:path";

const [home, model, name] = process.argv.slice(2) as [string, string, string];
const dir = join(home, "setup");
const file = readdirSync(dir).find((each) => /^open-.*\.html$/.test(each));
if (!file) throw new Error("no redirect file");
const url = new URL(/url=([^"]+)"/.exec(readFileSync(join(dir, file), "utf8"))![1]!.replace(/&amp;/g, "&"));

function post(path: string, body: unknown, cookie?: string): Promise<{ json: Record<string, unknown>; cookie?: string }> {
  return new Promise((resolve, reject) => {
    const req = request({ host: url.hostname, port: url.port, method: "POST", path, headers: { origin: url.origin, "content-type": "application/json", connection: "close", ...(cookie ? { cookie } : {}) } }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.on("end", () => {
        const set = res.headers["set-cookie"];
        resolve({ json: JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>, ...(set ? { cookie: set[0]!.split(";")[0]! } : {}) });
      });
    });
    req.on("error", reject);
    req.end(JSON.stringify(body));
  });
}

const start = await post(`${url.pathname}start`, {});
const tried = await post(`${url.pathname}try`, { model }, start.cookie);
const made = await post(`${url.pathname}create`, { name, model }, start.cookie);
console.log(JSON.stringify({ url: url.href, start: start.json.ok, tried: tried.json.ok, made: made.json.ok }));
process.exit(0);
