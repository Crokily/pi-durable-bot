import type { QuickTunnel } from "./tunnel.ts";

export type Via = "public-url" | "quick-tunnel" | "local" | "lan";

export interface PageServerStatus {
  port?: number;
  listening: boolean;
  problem?: string;
  via?: Via;
  address?: string;
  tunnel?: ReturnType<QuickTunnel["status"]>;
}

export function describePageServer(status: PageServerStatus | undefined, keptPort: number | undefined): string {
  if (!status) return `pages: not running${keptPort === undefined ? "" : ` (port ${keptPort})`}`;
  if (!status.listening) return `pages: not served: ${status.problem ?? "starting"}`;
  const port = `port ${status.port}`;
  if (status.problem) return `pages: ${port}; ${status.problem}`;
  if (status.address) return `pages: ${port}, ${status.address} (${status.via})`;
  const tunnel = status.tunnel?.error ? `; ${status.tunnel.error}` : "";
  return `pages: ${port}, no public address yet (quick-tunnel: it starts at the first pots page link${tunnel})`;
}
