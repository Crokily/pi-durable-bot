import { createCipheriv, createDecipheriv, createHash, createPublicKey, diffieHellman, generateKeyPair, type KeyObject, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { connect, type Socket } from "node:net";
import { readSecrets } from "../core/env-file.ts";

// It signs in as the server's own clients do. With a user name and a password, a server that offers Apple Remote
// Desktop's sign-in (type 30) gets that user: macOS Screen Sharing then shows that user's desktop, where with the VNC
// password alone it shows a login window of its own.

export const VNC_HOST = "127.0.0.1";

export interface VncTarget {
  readonly port: number;
  readonly password: Buffer | undefined;
  readonly user?: string;
  readonly passwordFile?: string;
  readonly requireApple?: (clientPort: number) => Promise<void>;
}

export interface DesktopLayout {
  readonly width: number;
  readonly height: number;
  readonly screens?: string;
}

export class VncError extends Error {}
class VncProblem extends VncError {}
/** The server rejected the Mac login: trying the same credentials again can lock the account. */
export class AppleLoginRefused extends VncProblem {}

const SECURITY_NONE = 1;
const SECURITY_VNC = 2;
const SECURITY_ARD = 30;
const SECURITY_NAMES: Record<number, string> = {
  1: "None",
  2: "VncAuth",
  5: "RA2",
  6: "RA2ne",
  13: "RA2_256",
  16: "Tight",
  18: "TLS",
  19: "VeNCrypt",
  22: "XVP",
  30: "Apple Remote Desktop",
  35: "Apple",
  113: "MSLogonII",
  129: "Unix login",
};
const EXTENDED_DESKTOP_SIZE = -308;
const MAX_READ = 64 * 1024 * 1024;

/** Single DES in ECB: DES-EDE with both keys the same is DES, and OpenSSL 3 still has DES-EDE by default. */
function des(key8: Buffer, data: Buffer, decrypt: boolean): Buffer {
  const key = Buffer.concat([key8, key8]);
  const cipher = decrypt ? createDecipheriv("des-ede-ecb", key, null) : createCipheriv("des-ede-ecb", key, null);
  cipher.setAutoPadding(false);
  return Buffer.concat([cipher.update(data), cipher.final()]);
}

const reverseBits = (byte: number) => {
  let out = 0;
  for (let bit = 0; bit < 8; bit++) out |= ((byte >> bit) & 1) << (7 - bit);
  return out;
};

/** The answer to a VncAuth challenge: the challenge encrypted with the password, whose bytes VNC reverses bit by bit. */
export function vncAuthResponse(password: Buffer, challenge: Buffer): Buffer {
  const key = Buffer.alloc(8);
  password.copy(key, 0, 0, 8);
  return des(Buffer.from([...key].map(reverseBits)), challenge, false);
}

/** The fixed key that vncpasswd files are encrypted with, {23,82,107,6,35,78,88,7}, in DES's own bit order. */
const PASSWD_FILE_KEY = Buffer.from("e84ad660c4721ae0", "hex");

export interface VncSecret {
  readonly password: Buffer;
  readonly user?: string;
}

export function readVncSecret(file: string): VncSecret {
  let data: Buffer;
  try {
    data = readFileSync(file);
  } catch (error) {
    throw new VncError(`cannot read the VNC password file ${file}: ${(error as NodeJS.ErrnoException).code ?? String(error)}`);
  }
  const text = data.toString("utf8");
  if (/(^|\n)\s*(export\s+)?VNC_PASSWORD\s*=/.test(text)) {
    const withUser = /(^|\n)\s*(export\s+)?VNC_USER\s*=/.test(text);
    let values: Record<string, string>;
    try {
      values = readSecrets(file, withUser ? ["VNC_PASSWORD", "VNC_USER"] : ["VNC_PASSWORD"]);
    } catch (error) {
      throw new VncError(error instanceof Error ? error.message : String(error));
    }
    return { password: Buffer.from(values.VNC_PASSWORD!, "utf8"), ...(withUser ? { user: values.VNC_USER! } : {}) };
  }
  const password = decodeVncPasswordFile(data);
  if (password) return { password };
  throw new VncError(`${file} is neither KEY=value lines with VNC_PASSWORD nor a VNC password file as vncpasswd writes it (8 bytes)`);
}

function padded(bytes: Buffer, length: number): Buffer {
  if (bytes.length >= length) return bytes.subarray(bytes.length - length);
  return Buffer.concat([Buffer.alloc(length - bytes.length), bytes]);
}

// Diffie-Hellman with the server's group, as a public key in DER (SubjectPublicKeyInfo with PKCS #3's dhKeyAgreement),
// so OpenSSL takes the group as it is: createDiffieHellman would first test that the prime is prime, which takes seconds
// with the 4096-bit group a Mac offers and stops the whole gateway while it does.

const DH_KEY_AGREEMENT = Buffer.from("06092a864886f70d010301", "hex");

function der(tag: number, ...parts: Buffer[]): Buffer {
  const body = Buffer.concat(parts);
  const length: number[] = [];
  for (let n = body.length; n > 0; n = Math.floor(n / 256)) length.unshift(n % 256);
  return Buffer.concat([Buffer.from(body.length < 0x80 ? [tag, body.length] : [tag, 0x80 | length.length, ...length]), body]);
}

function derInteger(bytes: Buffer): Buffer {
  let start = 0;
  while (start < bytes.length - 1 && bytes[start] === 0) start++;
  const value = bytes.subarray(start);
  return der(0x02, value[0]! & 0x80 ? Buffer.concat([Buffer.alloc(1), value]) : value);
}

export function dhPublicKey(prime: Buffer, generator: Buffer, value: Buffer): KeyObject {
  const group = der(0x30, derInteger(prime), derInteger(generator));
  const key = der(0x30, der(0x30, DH_KEY_AGREEMENT, group), der(0x03, Buffer.alloc(1), derInteger(value)));
  return createPublicKey({ key, format: "der", type: "spki" });
}

function derContent(data: Buffer, at: number): { start: number; end: number } {
  let length = data[at + 1]!;
  let start = at + 2;
  if (length & 0x80) {
    const count = length & 0x7f;
    length = 0;
    for (let index = 0; index < count; index++) length = length * 256 + data[start++]!;
  }
  return { start, end: start + length };
}

export function dhPublicValue(key: KeyObject): Buffer {
  const spki = key.export({ format: "der", type: "spki" });
  const algorithm = derContent(spki, derContent(spki, 0).start);
  const value = derContent(spki, derContent(spki, algorithm.end).start + 1);
  return spki.subarray(value.start, value.end);
}

export function dhKeyPair(prime: Buffer, generator: number): Promise<{ publicKey: KeyObject; privateKey: KeyObject }> {
  return new Promise((resolve, reject) =>
    generateKeyPair("dh", { prime, generator }, (error, publicKey, privateKey) => (error ? reject(error) : resolve({ publicKey, privateKey }))),
  );
}

export function dhSecret(privateKey: KeyObject, publicKey: KeyObject): Promise<Buffer> {
  return new Promise((resolve, reject) => diffieHellman({ privateKey, publicKey }, (error, secret) => (error ? reject(error) : resolve(secret))));
}

async function ardAuthResponse(user: string, password: Buffer, generator: Buffer, prime: Buffer, serverKey: Buffer): Promise<Buffer> {
  const name = Buffer.from(user, "utf8");
  if (name.length > 63) throw new VncError(`the user name in VNC_USER is ${name.length} bytes; Apple Remote Desktop's sign-in takes at most 63`);
  if (password.length > 63) throw new VncError(`the password in VNC_PASSWORD is ${password.length} bytes; Apple Remote Desktop's sign-in takes at most 63`);
  let ours: Buffer;
  let secret: Buffer;
  try {
    const theirs = dhPublicKey(prime, generator, serverKey);
    const pair = await dhKeyPair(prime, generator.readUInt16BE(0));
    ours = padded(dhPublicValue(pair.publicKey), prime.length);
    secret = padded(await dhSecret(pair.privateKey, theirs), prime.length);
  } catch (error) {
    throw new VncError(`its Diffie-Hellman group or key for Apple Remote Desktop's sign-in did not work: ${error instanceof Error ? error.message : String(error)}`);
  }
  const key = createHash("md5").update(secret).digest();
  const credentials = randomBytes(128);
  name.copy(credentials, 0);
  credentials[name.length] = 0;
  password.copy(credentials, 64);
  credentials[64 + password.length] = 0;
  const cipher = createCipheriv("aes-128-ecb", key, null);
  cipher.setAutoPadding(false);
  return Buffer.concat([cipher.update(credentials), cipher.final(), ours]);
}

export function encodeVncPasswordFile(password: Buffer): Buffer {
  const plain = Buffer.alloc(8);
  password.copy(plain, 0, 0, 8);
  return des(PASSWD_FILE_KEY, plain, false);
}

/** The password in a file as vncpasswd writes it (8 bytes, or 16 with a view-only one); undefined for other data. */
export function decodeVncPasswordFile(data: Buffer): Buffer | undefined {
  if (data.length !== 8 && data.length !== 16) return undefined;
  const plain = des(PASSWD_FILE_KEY, data.subarray(0, 8), true);
  const end = plain.indexOf(0);
  return end === -1 ? plain : plain.subarray(0, end);
}

export class Reader {
  #chunks: Buffer[] = [];
  #length = 0;
  #want: { n: number; skip: boolean; resolve: (data: Buffer) => void; reject: (error: Error) => void } | undefined;
  #error: Error | undefined;

  push(chunk: Buffer): void {
    if (this.#error) return;
    this.#chunks.push(chunk);
    this.#length += chunk.length;
    this.#serve();
  }

  read(n: number): Promise<Buffer> {
    if (this.#error) return Promise.reject(this.#error);
    if (n > MAX_READ) return Promise.reject(new VncError(`a message of ${n} bytes is too long`));
    if (this.#want) return Promise.reject(new Error("one read at a time"));
    return new Promise((resolve, reject) => {
      this.#want = { n, skip: false, resolve, reject };
      this.#serve();
    });
  }

  skip(n: number): Promise<void> {
    if (this.#error) return Promise.reject(this.#error);
    if (this.#want) return Promise.reject(new Error("one read at a time"));
    return new Promise((resolve, reject) => {
      this.#want = { n, skip: true, resolve: () => resolve(), reject };
      this.#serve();
    });
  }

  fail(error: Error): void {
    this.#error ??= error;
    const want = this.#want;
    this.#want = undefined;
    want?.reject(this.#error);
  }

  take(): Buffer {
    const all = Buffer.concat(this.#chunks);
    this.#chunks = [];
    this.#length = 0;
    return all;
  }

  #serve(): void {
    const want = this.#want;
    if (want?.skip) {
      while (want.n > 0 && this.#chunks.length > 0) {
        const chunk = this.#chunks[0]!;
        if (chunk.length <= want.n) {
          this.#chunks.shift();
          want.n -= chunk.length;
          this.#length -= chunk.length;
        } else {
          this.#chunks[0] = chunk.subarray(want.n);
          this.#length -= want.n;
          want.n = 0;
        }
      }
      if (want.n > 0) return;
      this.#want = undefined;
      want.resolve(Buffer.alloc(0));
      return;
    }
    if (!want || this.#length < want.n) return;
    const all = this.#chunks.length === 1 ? this.#chunks[0]! : Buffer.concat(this.#chunks);
    const rest = all.subarray(want.n);
    this.#chunks = rest.length > 0 ? [rest] : [];
    this.#length = rest.length;
    this.#want = undefined;
    want.resolve(all.subarray(0, want.n));
  }
}

export interface Channel {
  read(n: number): Promise<Buffer>;
  write(data: Buffer): void;
}

async function reasonText(channel: Channel): Promise<string> {
  const length = (await channel.read(4)).readUInt32BE(0);
  return (await channel.read(Math.min(length, 4096))).toString("utf8").trim();
}

function unsupported(types: readonly number[]): VncError {
  const names = types.map((type) => `${type}${SECURITY_NAMES[type] ? ` (${SECURITY_NAMES[type]})` : ""}`).join(", ");
  return new VncError(
    `it offers only these ways to sign in: ${names}. Pots signs in with None (1), VncAuth (2), the VNC password, or Apple Remote Desktop (30), a user name and password; set the VNC server to offer one of them (on this computer only, TLS adds nothing)`,
  );
}

async function signIn(channel: VncConnection, target: VncTarget): Promise<void> {
  const version = (await channel.read(12)).toString("latin1");
  const match = /^RFB (\d{3})\.(\d{3})\n$/.exec(version);
  if (!match) throw new VncError(`it does not speak VNC: it began with ${JSON.stringify(version)}`);
  const major = Number(match[1]);
  const minor = Number(match[2]);
  if (major < 3) throw new VncError(`it speaks RFB ${major}.${minor}, older than 3.3`);
  const ours = major > 3 || minor >= 8 ? 8 : minor >= 7 ? 7 : 3;
  channel.write(Buffer.from(`RFB 003.00${ours}\n`, "latin1"));
  let type: number;
  if (ours === 3) {
    type = (await channel.read(4)).readUInt32BE(0);
    if (type === 0) throw new VncError(`it refused the connection: ${await reasonText(channel)}`);
    if (type !== SECURITY_NONE && type !== SECURITY_VNC) throw unsupported([type]);
  } else {
    const count = (await channel.read(1))[0]!;
    if (count === 0) throw new VncError(`it refused the connection: ${await reasonText(channel)}`);
    const types = [...(await channel.read(count))];
    if (target.user !== undefined && target.password && types.includes(SECURITY_ARD)) type = SECURITY_ARD;
    else type = types.includes(SECURITY_NONE) ? SECURITY_NONE : types.includes(SECURITY_VNC) ? SECURITY_VNC : 0;
    if (type === 0 && types.includes(SECURITY_ARD)) {
      throw new VncError(
        `it asks for a user name and password (Apple Remote Desktop, 30), and ${target.passwordFile ?? 'bot.json\'s "vnc"'} has ${target.password ? "no VNC_USER" : "no password"}`,
      );
    }
    if (type === 0) throw unsupported(types);
    channel.write(Buffer.from([type]));
  }
  if (target.requireApple) {
    if (type !== SECURITY_ARD) throw new VncError("unlocking a Mac needs Apple Remote Desktop's account sign-in (30)");
    await target.requireApple(channel.socket.localPort!);
  }
  if (type === SECURITY_VNC) {
    if (!target.password) throw new VncError('it asks for a password, and bot.json\'s "vnc" has no "passwordFile"');
    const challenge = await channel.read(16);
    channel.write(vncAuthResponse(target.password, challenge));
  } else if (type === SECURITY_ARD) {
    const head = await channel.read(4);
    const keyLength = head.readUInt16BE(2);
    const prime = await channel.read(keyLength);
    const serverKey = await channel.read(keyLength);
    channel.write(await ardAuthResponse(target.user!, target.password!, head.subarray(0, 2), prime, serverKey));
  }
  // 3.3 and 3.7 send no result for None.
  if (ours === 8 || type !== SECURITY_NONE) {
    const result = (await channel.read(4)).readUInt32BE(0);
    if (result !== 0) {
      const why = ours === 8 ? await reasonText(channel).catch(() => "") : "";
      if (type === SECURITY_VNC) throw new VncError(`it refused the password in ${target.passwordFile ?? "the password file"}${why ? `: ${why}` : ""}`);
      if (type === SECURITY_ARD) throw new AppleLoginRefused(`the VNC server at ${VNC_HOST}:${target.port}: it refused the user name and password in ${target.passwordFile ?? "the password file"}${why ? `: ${why}` : ""}`);
      throw new VncError(`it refused the connection${why ? `: ${why}` : ""}`);
    }
  }
}

export interface ServerInit {
  readonly width: number;
  readonly height: number;
  readonly name: string;
  readonly bytes: Buffer;
}

export async function readServerInit(channel: Channel): Promise<ServerInit> {
  const head = await channel.read(24);
  const nameLength = head.readUInt32BE(20);
  const name = await channel.read(nameLength);
  return {
    width: head.readUInt16BE(0),
    height: head.readUInt16BE(2),
    name: name.toString("utf8"),
    bytes: Buffer.concat([head, name]),
  };
}

export interface VncConnection extends Channel {
  readonly socket: Socket;
  readonly reader: Reader;
  skip(n: number): Promise<void>;
  handOver(sink: (chunk: Buffer) => void): void;
}

function connectionProblem(error: unknown, port: number): VncError {
  if (error instanceof VncProblem) return error;
  if (error instanceof VncError) return new VncProblem(`the VNC server at ${VNC_HOST}:${port}: ${error.message}`);
  const code = (error as NodeJS.ErrnoException).code;
  if (code === "ECONNREFUSED") return new VncProblem(`no VNC server listens at ${VNC_HOST}:${port} (the port of "vnc" in bot.json)`);
  return new VncProblem(`could not talk to the VNC server at ${VNC_HOST}:${port}: ${code ?? (error instanceof Error ? error.message : String(error))}`);
}

export async function connectVnc(target: VncTarget, timeoutMs: number): Promise<VncConnection> {
  const socket = connect({ host: VNC_HOST, port: target.port });
  socket.setNoDelay(true);
  const reader = new Reader();
  const toReader = (chunk: Buffer) => reader.push(chunk);
  socket.on("data", toReader);
  const failed = (error: Error) => reader.fail(error);
  socket.on("error", failed);
  socket.on("close", () => reader.fail(new VncError("it closed the connection")));
  const connection: VncConnection = {
    socket,
    reader,
    read: (n) => reader.read(n),
    skip: (n) => reader.skip(n),
    write: (data) => {
      socket.write(data);
    },
    handOver: (sink) => {
      socket.off("data", toReader);
      const rest = reader.take();
      if (rest.length > 0) sink(rest);
      socket.on("data", sink);
    },
  };
  const timer = setTimeout(() => {
    reader.fail(new VncError(`it did not finish signing in within ${Math.round(timeoutMs / 1000)} seconds`));
    socket.destroy();
  }, timeoutMs);
  try {
    await new Promise<void>((resolve, reject) => {
      socket.once("connect", resolve);
      socket.once("error", reject);
    });
    await signIn(connection, target);
    return connection;
  } catch (error) {
    socket.destroy();
    throw connectionProblem(error, target.port);
  } finally {
    clearTimeout(timer);
  }
}

async function withSession<T>(target: VncTarget, timeoutMs: number, work: (connection: VncConnection, init: ServerInit) => Promise<T>): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  const connection = await connectVnc(target, timeoutMs);
  const timer = setTimeout(
    () => {
      connection.reader.fail(new VncError(`it did not answer within ${Math.round(timeoutMs / 1000)} seconds`));
      connection.socket.destroy();
    },
    Math.max(1, deadline - Date.now()),
  );
  try {
    connection.write(Buffer.from([1]));
    const init = await readServerInit(connection);
    return await work(connection, init);
  } catch (error) {
    throw connectionProblem(error, target.port);
  } finally {
    clearTimeout(timer);
    connection.socket.destroy();
  }
}

function setEncodings(encodings: readonly number[]): Buffer {
  const message = Buffer.alloc(4 + 4 * encodings.length);
  message[0] = 2;
  message.writeUInt16BE(encodings.length, 2);
  encodings.forEach((encoding, index) => message.writeInt32BE(encoding, 4 + 4 * index));
  return message;
}

/**
 * The pixel format of Pots' own connections: 16-bit true colour (RGB565), whose pixels it then reads as 2 bytes each.
 * It does not look at them, and the server's own format can be too large for it: a raw row of a 7680-wide desktop at
 * 32 bits is 30,720 bytes, more than LibVNCServer's (x11vnc's) 30,000-byte buffer, and it closes the connection.
 */
const PROBE_BYTES_PER_PIXEL = 2;
function setPixelFormat(): Buffer {
  const message = Buffer.alloc(20);
  message[4] = 8 * PROBE_BYTES_PER_PIXEL;
  message[5] = 16;
  message[7] = 1;
  message.writeUInt16BE(31, 8);
  message.writeUInt16BE(63, 10);
  message.writeUInt16BE(31, 12);
  message[14] = 11;
  message[15] = 5;
  message[16] = 0;
  return message;
}

/**
 * A FramebufferUpdateRequest for the whole framebuffer, as a VNC viewer asks. Only that area is sure to hold a
 * screen: where several displays make one framebuffer, a point such as (0,0) can be on none of them, and Apple's
 * Screen Sharing does not answer a request for such an area.
 */
function updateRequest(incremental: boolean, init: ServerInit): Buffer {
  const message = Buffer.alloc(10);
  message[0] = 3;
  message[1] = incremental ? 1 : 0;
  message.writeUInt16BE(init.width, 6);
  message.writeUInt16BE(init.height, 8);
  return message;
}

export const KEYSYM = { enter: 0xff0d, control: 0xffe3, shift: 0xffe1, super: 0xffeb } as const;

export interface KeyPresser {
  press(keysym: number, modifier?: number): Promise<void>;
  type(text: string): void;
  close(): void;
}

export async function openKeyPresser(target: VncTarget, timeoutMs = 10_000): Promise<KeyPresser> {
  const deadline = Date.now() + timeoutMs;
  const connection = await connectVnc(target, timeoutMs);
  const timer = setTimeout(
    () => {
      connection.reader.fail(new VncError(`it did not answer within ${Math.round(timeoutMs / 1000)} seconds`));
      connection.socket.destroy();
    },
    Math.max(1, deadline - Date.now()),
  );
  try {
    connection.write(Buffer.from([1]));
    const init = await readServerInit(connection);
    // UltraVNC takes a client's keys only once it asked for the screen and had its answer.
    connection.write(setPixelFormat());
    connection.write(setEncodings([0]));
    connection.write(updateRequest(false, init));
    await nextUpdate(connection);
  } catch (error) {
    connection.socket.destroy();
    throw connectionProblem(error, target.port);
  } finally {
    clearTimeout(timer);
  }
  connection.handOver(() => {});
  const port = target.port;
  const check = () => {
    if (connection.socket.destroyed) throw new VncError(`the VNC server at ${VNC_HOST}:${port} closed the connection`);
  };
  const key = (keysym: number, down: boolean) => {
    const message = Buffer.alloc(8);
    message[0] = 4;
    message[1] = down ? 1 : 0;
    message.writeUInt32BE(keysym, 4);
    return message;
  };
  const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  return {
    press: async (keysym, modifier) => {
      check();
      if (modifier !== undefined) connection.write(key(modifier, true));
      connection.write(key(keysym, true));
      await pause(40);
      connection.write(key(keysym, false));
      if (modifier !== undefined) connection.write(key(modifier, false));
      await pause(60);
    },
    type: (text) => {
      check();
      const events: Buffer[] = [];
      for (const char of text) {
        const code = char.codePointAt(0)!;
        const sym = code <= 0xff ? code : 0x01000000 | code;
        const capital = char !== char.toLowerCase() && char === char.toUpperCase();
        if (capital) events.push(key(KEYSYM.shift, true));
        events.push(key(sym, true), key(sym, false));
        if (capital) events.push(key(KEYSYM.shift, false));
      }
      connection.write(Buffer.concat(events));
    },
    close: () => connection.socket.end(),
  };
}

interface LayoutRect {
  reason: number;
  status: number;
  width: number;
  height: number;
  screens: Buffer;
}

async function nextUpdate(connection: VncConnection): Promise<LayoutRect[]> {
  for (;;) {
    const type = (await connection.read(1))[0]!;
    if (type === 0) {
      const head = await connection.read(3);
      const count = head.readUInt16BE(1);
      const layouts: LayoutRect[] = [];
      for (let index = 0; index < count; index++) {
        const rect = await connection.read(12);
        const [x, y, width, height] = [rect.readUInt16BE(0), rect.readUInt16BE(2), rect.readUInt16BE(4), rect.readUInt16BE(6)];
        const encoding = rect.readInt32BE(8);
        if (encoding === 0) await connection.skip(width * height * PROBE_BYTES_PER_PIXEL);
        else if (encoding === EXTENDED_DESKTOP_SIZE) {
          const screens = (await connection.read(4))[0]!;
          layouts.push({ reason: x, status: y, width, height, screens: await connection.read(16 * screens) });
        } else if (encoding !== -223) throw new VncError(`it sent encoding ${encoding}, which Pots did not ask for`);
      }
      return layouts;
    }
    if (type === 1) {
      const head = await connection.read(5);
      await connection.read(6 * head.readUInt16BE(3));
    } else if (type === 3) {
      const length = (await connection.read(7)).readInt32BE(3);
      await connection.read(Math.abs(length));
    } else if (type !== 2) throw new VncError(`it sent message type ${type}, which Pots did not ask for`);
  }
}

async function layoutFrom(connection: VncConnection, init: ServerInit, wanted: (rect: LayoutRect) => boolean, updates: number): Promise<LayoutRect | undefined> {
  for (let index = 0; index < updates; index++) {
    const found = (await nextUpdate(connection)).find(wanted);
    if (found) return found;
    connection.write(updateRequest(true, init));
  }
  return undefined;
}

export function readDesktopLayout(target: VncTarget, timeoutMs = 10_000): Promise<DesktopLayout> {
  return withSession(target, timeoutMs, async (connection, init) => {
    connection.write(setPixelFormat());
    connection.write(setEncodings([EXTENDED_DESKTOP_SIZE]));
    connection.write(updateRequest(false, init));
    const layout = await layoutFrom(connection, init, () => true, 1);
    return { width: init.width, height: init.height, ...(layout ? { screens: layout.screens.toString("base64") } : {}) };
  });
}

export function restoreDesktopLayout(target: VncTarget, wanted: DesktopLayout, timeoutMs = 10_000): Promise<string> {
  return withSession(target, timeoutMs, async (connection, init) => {
    if (!wanted.screens) return init.width === wanted.width && init.height === wanted.height ? "same" : "unsupported";
    connection.write(setPixelFormat());
    connection.write(setEncodings([EXTENDED_DESKTOP_SIZE]));
    connection.write(updateRequest(false, init));
    const now = await layoutFrom(connection, init, () => true, 1);
    if (!now) return "unsupported";
    if (now.width === wanted.width && now.height === wanted.height && now.screens.toString("base64") === wanted.screens) return "same";
    const screens = Buffer.from(wanted.screens, "base64");
    const message = Buffer.alloc(8);
    message[0] = 251;
    message.writeUInt16BE(wanted.width, 2);
    message.writeUInt16BE(wanted.height, 4);
    message[6] = screens.length / 16;
    connection.write(Buffer.concat([message, screens]));
    connection.write(updateRequest(true, init));
    const answer = await layoutFrom(connection, init, (rect) => rect.reason === 1, 8);
    if (!answer) throw new VncError("it did not answer the request to change the desktop's size");
    return answer.status === 0 ? "set" : `refused ${answer.status}`;
  });
}

export const sizeText = (layout: { width: number; height: number }) => `${layout.width}×${layout.height}`;
