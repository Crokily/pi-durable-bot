import type { InvokeResponse } from "@microsoft/teams.api";
import { App, type AppOptions, type HttpRouteHandler, type IActivityEvent, type IHttpServerAdapter, type IPlugin } from "@microsoft/teams.apps";
import type { ILogger } from "@microsoft/teams.common";

export class TeamsApp extends App {
  readonly #handle: (activity: Record<string, any>) => Promise<InvokeResponse>;

  constructor(handle: (activity: Record<string, any>) => Promise<InvokeResponse>, options: AppOptions<IPlugin>) {
    super(options);
    this.#handle = handle;
  }

  override async onActivity(event: IActivityEvent): Promise<InvokeResponse> {
    return this.#handle(event.body as Record<string, any>);
  }
}

export class RouteAdapter implements IHttpServerAdapter {
  handler?: HttpRouteHandler;

  registerRoute(_method: "POST", _path: string, handler: HttpRouteHandler): void {
    this.handler = handler;
  }
}

export interface SocketConnection {
  start(signal?: AbortSignal): Promise<void>;
  stop(): Promise<void>;
}

export interface SocketHandlers {
  onActivity(envelope: unknown): Promise<unknown>;
  onReady(frame: { connectionId?: string }): void;
  onClosed(error?: Error): void;
}

export function useSocketConnections(app: App, make: (handlers: SocketHandlers) => SocketConnection): void {
  const adapter = app.socketMode as unknown as { createConnection: (url: string, handlers: SocketHandlers) => SocketConnection } | undefined;
  if (!adapter) throw new Error("the app is not in Socket Mode");
  adapter.createConnection = (_url, handlers) => make(handlers);
}

export function quietLogger(log: (message: string, data?: Record<string, unknown>) => void): ILogger {
  const line = (level: string) => (...parts: unknown[]) =>
    log(`Teams SDK ${level}`, { message: parts.map((part) => (part instanceof Error ? part.message : typeof part === "string" ? part : safeJson(part))).join(" ").slice(0, 2000) });
  const logger: ILogger = {
    debug: () => {},
    trace: () => {},
    info: () => {},
    warn: line("warning"),
    error: line("error"),
    log: (level, ...parts) => (level === "error" || level === "warn" ? line(level)(...parts) : undefined),
    child: () => logger,
  };
  return logger;
}

function safeJson(value: unknown): string {
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}
