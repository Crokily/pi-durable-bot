import { createDecipheriv, createHash, getDiffieHellman, randomBytes } from "node:crypto";
import { createServer, type Server, type Socket } from "node:net";
import { dhKeyPair, dhPublicKey, dhPublicValue, dhSecret, Reader, vncAuthResponse } from "../../src/pages/rfb.ts";

// RFB security types (https://www.iana.org/assignments/rfb/rfb.xhtml).
export const SECURITY_NONE = 1;
export const SECURITY_VNC = 2;
export const SECURITY_TIGHT = 16;
export const SECURITY_VENCRYPT = 19;
export const SECURITY_ARD = 30;

export interface FakeVncOptions {
  readonly version?: string;
  readonly security?: readonly number[];
  readonly password?: string;
  readonly user?: string;
  /** RFC 2409's 1024-bit group (https://www.rfc-editor.org/rfc/rfc2409#section-6.2), or RFC 3526's 4096-bit prime (https://www.rfc-editor.org/rfc/rfc3526#section-5) with generator 5. */
  readonly dhGroup?: "modp2" | "modp16-g5";
  readonly resizable?: boolean;
  readonly width?: number;
  readonly height?: number;
  readonly name?: string;
  readonly displays?: readonly { x: number; y: number; width: number; height: number }[];
  /** LibVNCServer 0.9.13 closes the connection when one raw row is longer than its 30,000-byte buffer (https://github.com/LibVNC/libvncserver/blob/LibVNCServer-0.9.13/rfb/rfb.h#L558, https://github.com/LibVNC/libvncserver/blob/LibVNCServer-0.9.13/libvncserver/rfbserver.c#L3431-L3436). */
  readonly rawRowLimit?: number;
}

const ZEROS = Buffer.alloc(64 * 1024);

export interface FakeConnection {
  clientPort?: number;
  shared?: boolean;
  type?: number;
  login?: { user?: string; password?: string };
  turnsBeforeAnswer?: number;
  signedIn: boolean;
  encodings: number[];
  keys: { keysym: number; down: boolean }[];
  pointers: { x: number; y: number; mask: number }[];
  resizes: { width: number; height: number }[];
  requests: { incremental: boolean; x: number; y: number; width: number; height: number }[];
  bytesPerPixel: number;
  closed: boolean;
}

export class FakeVnc {
  readonly connections: FakeConnection[] = [];
  width: number;
  height: number;
  readonly #server: Server;
  readonly #options: FakeVncOptions;
  readonly #live = new Set<{ socket: Socket; connection: FakeConnection; pending: Buffer[] }>();
  #screenId = 0x6b8b4567;

  private constructor(server: Server, options: FakeVncOptions) {
    this.#server = server;
    this.#options = options;
    this.width = options.width ?? 1280;
    this.height = options.height ?? 800;
  }

  static async start(options: FakeVncOptions = {}): Promise<FakeVnc> {
    let vnc: FakeVnc | undefined;
    const server = createServer((socket) => vnc!.#serve(socket));
    vnc = new FakeVnc(server, options);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    return vnc;
  }

  get port(): number {
    return (this.#server.address() as { port: number }).port;
  }

  get open(): number {
    return [...this.#live].length;
  }

  async close(): Promise<void> {
    for (const client of this.#live) client.socket.destroy();
    await new Promise<void>((resolve) => this.#server.close(() => resolve()));
  }

  #layoutRect(reason: number, status: number): Buffer {
    const screens = this.#options.displays ?? [{ x: 0, y: 0, width: this.width, height: this.height }];
    const rect = Buffer.alloc(12 + 4 + 16 * screens.length);
    rect.writeUInt16BE(reason, 0);
    rect.writeUInt16BE(status, 2);
    rect.writeUInt16BE(this.width, 4);
    rect.writeUInt16BE(this.height, 6);
    rect.writeInt32BE(-308, 8);
    rect[12] = screens.length;
    screens.forEach(({ x, y, width, height }, i) => {
      const at = 16 + i * 16;
      rect.writeUInt32BE(this.#screenId + i, at);
      rect.writeUInt16BE(x, at + 4);
      rect.writeUInt16BE(y, at + 6);
      rect.writeUInt16BE(width, at + 8);
      rect.writeUInt16BE(height, at + 10);
    });
    return rect;
  }

  async #serve(socket: Socket): Promise<void> {
    const options = this.#options;
    const connection: FakeConnection = { clientPort: socket.remotePort, signedIn: false, encodings: [], keys: [], pointers: [], resizes: [], requests: [], bytesPerPixel: 4, closed: false };
    this.connections.push(connection);
    const client = { socket, connection, pending: [] as Buffer[] };
    const reader = new Reader();
    socket.on("data", (chunk: Buffer) => reader.push(chunk));
    socket.on("close", () => {
      connection.closed = true;
      this.#live.delete(client);
      reader.fail(new Error("closed"));
    });
    socket.on("error", () => {});
    const read = (n: number) => reader.read(n);
    const send = async (data: Buffer) => {
      if (socket.write(data) || socket.destroyed) return;
      await new Promise<void>((resolve) => {
        const done = () => {
          socket.off("drain", done).off("close", done);
          resolve();
        };
        socket.on("drain", done).on("close", done);
      });
    };
    try {
      const version = options.version ?? "003.008";
      socket.write(`RFB ${version}\n`);
      const theirs = (await read(12)).toString("latin1");
      const minor = Number(theirs.slice(8, 11));
      const security = options.security ?? [SECURITY_VNC];
      let type: number;
      if (minor === 3) {
        type = security[0]!;
        const message = Buffer.alloc(4);
        message.writeUInt32BE(type);
        socket.write(message);
      } else {
        socket.write(Buffer.from([security.length, ...security]));
        if (security.length === 0) {
          const reason = Buffer.from("no way in");
          const length = Buffer.alloc(4);
          length.writeUInt32BE(reason.length);
          socket.write(Buffer.concat([length, reason]));
          socket.end();
          return;
        }
        type = (await read(1))[0]!;
      }
      connection.type = type;
      let ok = true;
      if (type === SECURITY_ARD) {
        // Security type 30 is Diffie-Hellman, then the user name and password in AES ECB (https://github.com/rfbproto/rfbproto/blob/3e750973cfce804d2885e6c44127dc5727f1a211/rfbproto.rst#diffie-hellman-authentication).
        let prime: Buffer;
        let generator: number;
        let ours: Buffer;
        let secretWith: (theirs: Buffer) => Promise<Buffer>;
        if (options.dhGroup === "modp16-g5") {
          prime = getDiffieHellman("modp16").getPrime();
          generator = 5;
          const pair = await dhKeyPair(prime, generator);
          ours = dhPublicValue(pair.publicKey);
          secretWith = (theirs) => dhSecret(pair.privateKey, dhPublicKey(prime, Buffer.from([0, generator]), theirs));
        } else {
          const dh = getDiffieHellman("modp2");
          prime = dh.getPrime();
          generator = 2;
          ours = dh.generateKeys();
          secretWith = async (theirs) => dh.computeSecret(theirs);
        }
        const fixed = (bytes: Buffer) => Buffer.concat([Buffer.alloc(prime.length), bytes]).subarray(-prime.length);
        const head = Buffer.alloc(4);
        head.writeUInt16BE(generator, 0);
        head.writeUInt16BE(prime.length, 2);
        socket.write(Buffer.concat([head, prime, fixed(ours)]));
        let answered = false;
        let turns = 0;
        const turn = () => {
          if (answered) return;
          turns++;
          setImmediate(turn);
        };
        setImmediate(turn);
        const answer = await read(128 + prime.length).finally(() => (answered = true));
        connection.turnsBeforeAnswer = turns;
        const key = createHash("md5").update(fixed(await secretWith(answer.subarray(128)))).digest();
        const decipher = createDecipheriv("aes-128-ecb", key, null);
        decipher.setAutoPadding(false);
        const plain = Buffer.concat([decipher.update(answer.subarray(0, 128)), decipher.final()]);
        const field = (at: number) => {
          const end = plain.subarray(at, at + 64).indexOf(0);
          return end === -1 ? undefined : plain.subarray(at, at + end).toString("utf8");
        };
        connection.login = { user: field(0), password: field(64) };
        ok = field(0) === options.user && field(64) === options.password;
      }
      if (type === SECURITY_VNC) {
        const challenge = randomBytes(16);
        socket.write(challenge);
        const answer = await read(16);
        ok = answer.equals(vncAuthResponse(Buffer.from(options.password ?? "", "utf8"), challenge));
      }
      if (minor >= 8 || type !== SECURITY_NONE) {
        const result = Buffer.alloc(4);
        result.writeUInt32BE(ok ? 0 : 1);
        socket.write(result);
        if (!ok) {
          if (minor >= 8) {
            const reason = Buffer.from("Authentication failed");
            const length = Buffer.alloc(4);
            length.writeUInt32BE(reason.length);
            socket.write(Buffer.concat([length, reason]));
          }
          socket.end();
          return;
        }
      }
      connection.signedIn = true;
      connection.shared = (await read(1))[0] !== 0;
      const name = Buffer.from(options.name ?? "fake desktop", "utf8");
      const init = Buffer.alloc(24);
      init.writeUInt16BE(this.width, 0);
      init.writeUInt16BE(this.height, 2);
      init[4] = 32;
      init[5] = 24;
      init[7] = 1;
      init.writeUInt16BE(255, 8);
      init.writeUInt16BE(255, 10);
      init.writeUInt16BE(255, 12);
      init[14] = 16;
      init[15] = 8;
      init[16] = 0;
      init.writeUInt32BE(name.length, 20);
      socket.write(Buffer.concat([init, name]));
      this.#live.add(client);
      for (;;) {
        const message = (await read(1))[0]!;
        if (message === 0) connection.bytesPerPixel = (await read(19))[3]! / 8;
        else if (message === 2) {
          const head = await read(3);
          const count = head.readUInt16BE(1);
          const list = await read(4 * count);
          connection.encodings = Array.from({ length: count }, (_, index) => list.readInt32BE(4 * index));
        } else if (message === 3) {
          const request = await read(9);
          const incremental = request[0] === 1;
          const [x, y, width, height] = [request.readUInt16BE(1), request.readUInt16BE(3), request.readUInt16BE(5), request.readUInt16BE(7)];
          connection.requests.push({ incremental, x, y, width, height });
          const rects: { head: Buffer; pixels: number }[] = [];
          if (!incremental) {
            const areas = options.displays ?? [{ x, y, width: 1, height: 1 }];
            for (const display of areas) {
              const left = Math.max(x, display.x);
              const top = Math.max(y, display.y);
              const right = Math.min(x + width, display.x + display.width);
              const bottom = Math.min(y + height, display.y + display.height);
              if (right <= left || bottom <= top) continue;
              const head = Buffer.alloc(12);
              head.writeUInt16BE(left, 0);
              head.writeUInt16BE(top, 2);
              head.writeUInt16BE(right - left, 4);
              head.writeUInt16BE(bottom - top, 6);
              if (options.rawRowLimit !== undefined && (right - left) * connection.bytesPerPixel > options.rawRowLimit) throw new Error("raw row too long");
              rects.push({ head, pixels: (right - left) * (bottom - top) * connection.bytesPerPixel });
            }
            if (rects.length === 0) continue;
            if (options.resizable && connection.encodings.includes(-308)) rects.push({ head: this.#layoutRect(0, 0), pixels: 0 });
          }
          rects.push(...client.pending.splice(0).map((head) => ({ head, pixels: 0 })));
          if (rects.length > 0) {
            const head = Buffer.alloc(4);
            head.writeUInt16BE(rects.length, 2);
            await send(head);
            for (const rect of rects) {
              await send(rect.head);
              for (let left = rect.pixels; left > 0; left -= ZEROS.length) await send(ZEROS.subarray(0, Math.min(left, ZEROS.length)));
            }
          }
        } else if (message === 4) {
          const key = await read(7);
          connection.keys.push({ down: key[0] === 1, keysym: key.readUInt32BE(3) });
        } else if (message === 5) {
          const pointer = await read(5);
          connection.pointers.push({ mask: pointer[0]!, x: pointer.readUInt16BE(1), y: pointer.readUInt16BE(3) });
        } else if (message === 6) {
          const head = await read(7);
          await read(head.readUInt32BE(3));
        } else if (message === 251) {
          const head = await read(7);
          const [width, height, count] = [head.readUInt16BE(1), head.readUInt16BE(3), head[5]!];
          const screens = await read(16 * count);
          connection.resizes.push({ width, height });
          if (!options.resizable) {
            client.pending.push(this.#layoutRect(1, 1));
            continue;
          }
          this.width = width;
          this.height = height;
          this.#screenId = screens.readUInt32BE(0);
          client.pending.push(this.#layoutRect(1, 0));
          for (const other of this.#live) if (other !== client && other.connection.encodings.includes(-308)) other.pending.push(this.#layoutRect(2, 0));
        } else throw new Error(`unknown client message ${message}`);
      }
    } catch {
      socket.destroy();
    }
  }
}
