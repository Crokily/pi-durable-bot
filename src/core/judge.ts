import type { TelemetrySpan } from "@earendil-works/pi-telemetry";

export type AuthorKind = "me" | "bot" | "person";

export interface JudgeFile {
  readonly name?: string;
  readonly type?: string;
  readonly size?: string;
  readonly image?: number;
}

export interface JudgePreview {
  readonly site?: string;
  readonly title?: string;
  readonly text?: string;
  readonly url?: string;
}

export interface JudgeMessage {
  readonly id: string;
  readonly new?: true;
  readonly unread?: true;
  readonly deleted?: true;
  readonly time: string;
  readonly author?: string;
  readonly authorIs?: AuthorKind;
  readonly notice?: string;
  readonly threadName?: string;
  readonly replyInThreadOf?: string;
  readonly alsoSentToPlace?: true;
  readonly quote?: { readonly id?: string; readonly author?: string; readonly text?: string; readonly deleted?: true; readonly notInLog?: true };
  readonly forwardedFrom?: string;
  readonly text?: string;
  readonly parts?: readonly ({ readonly text: string } | { readonly quote: string })[];
  readonly mentions?: readonly string[];
  readonly files?: readonly JudgeFile[];
  readonly previews?: readonly JudgePreview[];
  readonly reactions?: Readonly<Record<string, readonly string[]>>;
  readonly edited?: true;
  readonly replies?: { readonly count: number; readonly by: readonly string[]; readonly last: string; readonly open?: true };
  readonly threadReplies?: readonly JudgeItem[];
}

export interface JudgeNotice {
  readonly time: string;
  readonly notice: string;
}

export interface JudgeThread {
  readonly id: string;
  readonly time: string;
  readonly threadName?: string;
  readonly firstMessage: "not in the log";
  readonly replies: { readonly count: number; readonly by: readonly string[]; readonly last: string; readonly open?: true };
  readonly threadReplies?: readonly JudgeItem[];
}

export type JudgeItem = JudgeMessage | JudgeNotice | JudgeThread;

export interface JudgeEvent {
  readonly what: string;
  readonly message?: string;
  readonly where: string;
  readonly author: string;
  readonly time: string;
  readonly emoji?: string;
  readonly text?: string;
  readonly data?: string;
}

export interface JudgeImageFile {
  readonly path: string;
  readonly type?: string;
  readonly name?: string;
}

export interface JudgeInput {
  readonly name: string;
  readonly account?: string;
  readonly responsibilities: string;
  readonly now: string;
  readonly place: { readonly name: string; readonly kind: string; readonly description?: string };
  readonly placeView: readonly JudgeItem[];
  readonly threadPane?: { readonly firstMessage: JudgeMessage | JudgeThread; readonly earlierRepliesNotShown?: number; readonly replies: readonly JudgeItem[] };
  readonly events: readonly JudgeEvent[];
  readonly images?: readonly JudgeImageFile[];
}

export interface JudgeAnswer {
  readonly related: number;
  readonly respond: number;
  readonly again?: { readonly inMs: number; readonly words: readonly string[] };
}

export class JudgeRefused extends Error {
  readonly tooLong: boolean;

  constructor(message: string, tooLong: boolean) {
    super(message);
    this.tooLong = tooLong;
  }
}

export interface Judge {
  judge(input: JudgeInput, trace?: TelemetrySpan): Promise<JudgeAnswer>;
  takesImages?(): Promise<boolean>;
  fits?(input: JudgeInput): Promise<boolean>;
}
