import type { Address } from "../../core/channel.ts";

export type Parsed = { space: string; message?: string } | { handle: string };

export const normal = (handle: string) => (handle.includes("@") ? handle.toLowerCase() : handle);

export class Addresses {
  readonly id: string;

  constructor(id: string) {
    this.id = id;
  }

  owns(address: Address): boolean {
    return address.startsWith(`${this.id}:`);
  }

  placeOf(address: Address): Address | undefined {
    const parsed = this.parse(address);
    return "space" in parsed ? this.place(parsed.space) : undefined;
  }

  place(space: string): Address {
    return `${this.id}:#${space}`;
  }

  message(space: string, message: string): Address {
    return `${this.id}:#${space}/${message}`;
  }

  person(handle: string, proven = true): Address {
    return `${this.id}:${proven ? "@" : "unverified:"}${normal(handle)}`;
  }

  protected parse(address: Address): Parsed {
    const rest = this.owns(address) ? address.slice(this.id.length + 1) : "";
    const [, space, message] = /^#([^\s/]+)(?:\/([^\s/]+))?$/.exec(rest) ?? [];
    if (space) return { space, ...(message ? { message } : {}) };
    const [, handle] = /^(?:@|unverified:)([^\s/]+)$/.exec(rest) ?? [];
    if (handle) return { handle: normal(handle) };
    throw new Error(`not a ${this.id} address: ${address}`);
  }
}
