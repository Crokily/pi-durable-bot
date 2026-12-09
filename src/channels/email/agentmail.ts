import { setTimeout as sleep } from "node:timers/promises";
import WebSocket from "ws";

// AgentMail's own way to hear of new email at once. Its IMAP server, which the channel reads, shows a new email about a
// minute after it came; AgentMail's WebSocket tells within seconds (https://docs.agentmail.to/websockets). So on an
// AgentMail mailbox the channel also listens there, and reads each email it hears of from AgentMail's REST API, as
// the message's source (Get Raw Message), at once. IMAP stays the record: what the socket missed, IMAP brings, and
// what both bring is stored once, by its Message-ID.

/** Where AgentMail's API and WebSocket are, for a mailbox on its IMAP server; tests give their own. */
export interface AgentMailHosts {
  readonly api: string;
  readonly ws: string;
}

/** AgentMail's hosts for its IMAP server, or undefined for another provider's. */
export function agentMailHosts(imapHost: string): AgentMailHosts | undefined {
  const host = imapHost.toLowerCase();
  if (host === "imap.agentmail.to") return { api: "https://api.agentmail.to", ws: "wss://ws.agentmail.to" };
  if (host === "imap.agentmail.eu") return { api: "https://api.agentmail.eu", ws: "wss://ws.agentmail.eu" };
  return undefined;
}

export class AgentMail {
  readonly #hosts: AgentMailHosts;
  readonly #key: string;
  readonly #inbox: string;

  constructor(hosts: AgentMailHosts, key: string, inbox: string) {
    this.#hosts = hosts;
    this.#key = key;
    this.#inbox = inbox;
  }

  /** A message's REST address, which Get Raw Message and the attachments are under. */
  messageUrl(messageId: string): string {
    return `${this.#hosts.api}/v0/inboxes/${encodeURIComponent(this.#inbox)}/messages/${encodeURIComponent(messageId)}`;
  }

  /** The source of a message of the inbox, by its Message-ID: Get Raw Message gives a short-lived download link. */
  async source(messageId: string, signal?: AbortSignal): Promise<Buffer> {
    const within = (ms: number) => AbortSignal.any([AbortSignal.timeout(ms), ...(signal ? [signal] : [])]);
    try {
      const asked = await fetch(`${this.messageUrl(messageId)}/raw`, { headers: { authorization: `Bearer ${this.#key}` }, signal: within(30_000) });
      const body = await asked.text();
      if (!asked.ok) throw new Error(`AgentMail Get Raw Message: HTTP ${asked.status}${body ? `: ${body.slice(0, 300)}` : ""}`);
      const link = (JSON.parse(body) as { download_url?: string }).download_url;
      if (!link) throw new Error("AgentMail Get Raw Message gave no download_url");
      const download = await fetch(link, { signal: within(120_000) });
      if (!download.ok) throw new Error(`AgentMail's raw message download: HTTP ${download.status}`);
      return Buffer.from(await download.arrayBuffer());
    } catch (error) {
      throw new Error(this.redact(error instanceof Error ? error.message : String(error)), { cause: error });
    }
  }

  /** A text with the API key taken out, for errors and logs. */
  redact(text: string): string {
    return text.split(this.#key).join("[AgentMail API key]");
  }

  /**
   * Listen until the signal ends it: subscribe to message.received of the inbox, and give each new email's Message-ID
   * and time to onMessage. The connection is made again after it drops, the waits growing to 5 minutes; a socket that
   * stops answering pings is dropped.
   */
  async listen(onMessage: (messageId: string, at: number) => void, signal: AbortSignal, onError: (error: unknown) => void): Promise<void> {
    let failures = 0;
    while (!signal.aborted) {
      const opened = await new Promise<boolean>((resolve) => {
        const socket = new WebSocket(`${this.#hosts.ws}/v0`, { headers: { authorization: `Bearer ${this.#key}` }, handshakeTimeout: 30_000 });
        let alive = true;
        let subscribed = false;
        let ping: NodeJS.Timeout | undefined;
        const stop = () => socket.terminate();
        signal.addEventListener("abort", stop);
        socket.on("pong", () => (alive = true));
        socket.on("open", () => {
          socket.send(JSON.stringify({ type: "subscribe", inbox_ids: [this.#inbox], event_types: ["message.received"] }));
          // A socket that stops answering pings is dropped, and made again.
          ping = setInterval(() => {
            if (!alive) {
              socket.terminate();
              return;
            }
            alive = false;
            socket.ping();
          }, 30_000);
        });
        socket.on("message", (data) => {
          alive = true;
          let event: { type?: string; event_type?: string; message?: { message_id?: string; created_at?: string; timestamp?: string }; name?: string; message_text?: string };
          try {
            event = JSON.parse(String(data)) as typeof event;
          } catch {
            return;
          }
          if (event.type === "subscribed") subscribed = true;
          else if (event.type === "error") onError(new Error(this.redact(`AgentMail's WebSocket: ${JSON.stringify(event).slice(0, 300)}`)));
          else if (event.type === "event" && event.event_type === "message.received" && event.message?.message_id) {
            const at = Date.parse(event.message.created_at ?? event.message.timestamp ?? "");
            onMessage(event.message.message_id, Number.isFinite(at) ? at : Date.now());
          }
        });
        socket.on("error", (error) => {
          if (!signal.aborted) onError(new Error(this.redact(error.message)));
        });
        socket.on("close", () => {
          clearInterval(ping);
          signal.removeEventListener("abort", stop);
          resolve(subscribed);
        });
      });
      if (signal.aborted) break;
      failures = opened ? 0 : failures + 1;
      await sleep(Math.min(5 * 60_000, 2_000 * 2 ** Math.min(failures, 8)), undefined, { signal }).catch(() => {});
    }
  }
}
