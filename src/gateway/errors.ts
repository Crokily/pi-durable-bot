import { Data } from "effect";

export class LogError extends Data.TaggedError("LogError")<{ readonly message: string; readonly cause: unknown }> {
  static from(cause: unknown): LogError {
    return new LogError({ message: message(cause), cause });
  }
}

export class ChannelError extends Data.TaggedError("ChannelError")<{ readonly message: string; readonly channel: string; readonly cause: unknown }> {
  static from(channel: string, cause: unknown): ChannelError {
    return new ChannelError({ message: cause instanceof Error ? cause.message : String(cause), channel, cause });
  }
}

export class NoChannelForAddress extends Data.TaggedError("NoChannelForAddress")<{ readonly message: string; readonly address: string }> {
  static of(address: string): NoChannelForAddress {
    return new NoChannelForAddress({ message: `no channel for address ${JSON.stringify(address)}. Copy addresses from a wake message or the log.`, address });
  }
}

export class UnknownChannel extends Data.TaggedError("UnknownChannel")<{ readonly message: string; readonly channel: string }> {}

export class BadSend extends Data.TaggedError("BadSend")<{ readonly message: string }> {}

export class BadHappening extends Data.TaggedError("BadHappening")<{ readonly message: string; readonly channel: string }> {}

export class BadTime extends Data.TaggedError("BadTime")<{ readonly message: string }> {}

export class BadName extends Data.TaggedError("BadName")<{ readonly message: string }> {}

export class BadRoutine extends Data.TaggedError("BadRoutine")<{ readonly message: string }> {}

export class BadForm extends Data.TaggedError("BadForm")<{ readonly message: string }> {}

export class NoWakeTarget extends Data.TaggedError("NoWakeTarget")<{ readonly message: string }> {}

export class JudgeError extends Data.TaggedError("JudgeError")<{ readonly message: string; readonly cause: unknown }> {}

export class DeliverError extends Data.TaggedError("DeliverError")<{ readonly message: string; readonly cause: unknown }> {}

export function message(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

export function failureText(failure: unknown): string {
  if (failure && typeof failure === "object" && "_tag" in failure && "message" in failure) {
    const { cause, message: text } = failure as { cause?: unknown; message: string };
    return cause instanceof Error ? String(cause) : text;
  }
  return String(failure);
}
