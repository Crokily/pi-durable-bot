import { createServer, request } from "node:http";
import { connect } from "node:net";
import { appendFileSync } from "node:fs";
const [port, log, login] = process.argv.slice(2);
const ok = (req) => !login || req.headers["proxy-authorization"] === `Basic ${Buffer.from(login).toString("base64")}`;
const note = (req, what) => appendFileSync(log, `${what} ${req.method} ${req.url}\n`);
const server = createServer((req, res) => {
  if (!ok(req)) { note(req, "407"); return void res.writeHead(407, { "proxy-authenticate": 'Basic realm="p"' }).end(); }
  note(req, "ok");
  const out = request(req.url, { method: req.method, headers: req.headers }, (from) => { res.writeHead(from.statusCode, from.headers); from.pipe(res); });
  out.on("error", () => res.writeHead(502).end());
  req.pipe(out);
});
server.on("connect", (req, socket, head) => {
  socket.on("error", () => {});
  if (!ok(req)) { note(req, "407"); return void socket.end('HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm="p"\r\nContent-Length: 0\r\n\r\n'); }
  note(req, "ok");
  const [host, p] = req.url.split(":");
  const up = connect(Number(p), host, () => { socket.write("HTTP/1.1 200 Connection Established\r\n\r\n"); up.write(head); up.pipe(socket); socket.pipe(up); });
  up.on("error", () => socket.destroy());
  socket.on("close", () => up.destroy());
});
server.listen(Number(port), "127.0.0.1");
