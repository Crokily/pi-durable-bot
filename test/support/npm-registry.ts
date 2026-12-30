import { createHash } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { gzipSync } from "node:zlib";

export interface NpmPackage {
  name: string;
  files: Record<string, string>;
  dependencies?: Record<string, string>;
}

function tarball(files: Record<string, string>): Buffer {
  const blocks = Object.entries(files).flatMap(([name, text]) => {
    const content = Buffer.from(text);
    const header = Buffer.alloc(512);
    const put = (value: string, at: number) => header.write(value, at, "latin1");
    put(`package/${name}`, 0);
    put("0000644\0", 100);
    put("0000000\0", 108);
    put("0000000\0", 116);
    put(`${content.length.toString(8).padStart(11, "0")}\0`, 124);
    put("00000000000\0", 136);
    put("        ", 148);
    put("0", 156);
    put("ustar\u000000", 257);
    put(`${header.reduce((sum, byte) => sum + byte, 0).toString(8).padStart(6, "0")}\0 `, 148);
    return [header, content, Buffer.alloc((512 - (content.length % 512)) % 512)];
  });
  return gzipSync(Buffer.concat([...blocks, Buffer.alloc(1024)]));
}

export class NpmRegistry {
  readonly url: string;
  readonly asked: string[] = [];
  readonly #close: () => Promise<void>;
  readonly #held = new Map<string, PromiseWithResolvers<void>>();

  private constructor(url: string, close: () => Promise<void>) {
    this.url = url;
    this.#close = close;
  }

  static async start(packages: readonly NpmPackage[]): Promise<NpmRegistry> {
    const version = "1.0.0";
    const served = new Map(packages.map(({ name, files, dependencies }) => [name, { dependencies, tar: tarball({ "package.json": JSON.stringify({ name, version, type: "module", main: "index.js", dependencies }), ...files }) }]));
    const server = createServer(async (request, response) => {
      const path = decodeURIComponent(new URL(request.url!, registry.url).pathname).slice(1);
      registry.asked.push(path);
      const found = served.get(path.replace(/\/-\/tar\.tgz$/, "").replace(/\/latest$/, ""));
      if (!found) return void response.writeHead(404, { "content-type": "application/json" }).end("{}");
      if (path.endsWith(".tgz")) {
        await registry.#held.get(path)?.promise;
        return void response.end(found.tar);
      }
      const name = path.replace(/\/latest$/, "");
      const dist = { tarball: `${registry.url}${name}/-/tar.tgz`, integrity: `sha512-${createHash("sha512").update(found.tar).digest("base64")}` };
      const manifest = { name, version, dependencies: found.dependencies, dist };
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify(path.endsWith("/latest") ? manifest : { name, "dist-tags": { latest: version }, versions: { [version]: manifest } }));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const registry = new NpmRegistry(`http://127.0.0.1:${(server.address() as AddressInfo).port}/`, () => {
      server.closeAllConnections();
      return new Promise((resolve) => server.close(() => resolve()));
    });
    return registry;
  }

  hold(name: string): { asked: () => boolean; release: () => void } {
    const path = `${name}/-/tar.tgz`;
    const held = Promise.withResolvers<void>();
    this.#held.set(path, held);
    return { asked: () => this.asked.includes(path), release: () => held.resolve() };
  }

  close(): Promise<void> {
    for (const { resolve } of this.#held.values()) resolve();
    return this.#close();
  }
}
