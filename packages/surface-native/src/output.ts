import {
  lilacEventTypes,
  type LilacBus,
  type NativeOutputEvent,
  type NativeOutputFrontier,
  type NativeOutputPayload,
} from "@stanley2058/lilac-event-bus";
import { nativeOutputEventId } from "@stanley2058/lilac-native-store/identity";
import { Result, TaggedError, type Result as ResultType } from "better-result";

import { ACTIVITY_LIMITS } from "./output-projection";

export type NativeTextPhase = "commentary" | "final_answer" | "unspecified";
export type { NativeOutputEvent, NativeOutputPayload } from "@stanley2058/lilac-event-bus";

export class NativeOutputPublishFailed extends TaggedError("NativeOutputPublishFailed")<{
  readonly message: string;
}> {}

export type NativeOutputPublication = ResultType<void, NativeOutputPublishFailed>;
export type NativeOutputSink = (event: NativeOutputEvent) => Promise<NativeOutputPublication>;

/** An event costs its reader about the same at any size, so paragraphs that end close together share one. */
const JOIN_WINDOW_MS = 500;
const JOIN_LIMIT = 64 * 1024;
/** A longer code block appears in pieces, so that its reader does not wait for all of it. */
const FENCE_LIMIT = 8 * 1024;
const FENCE_LINE = /^[ \t>]*(?:(?:[-+*]|\d{1,9}[.)])[ \t]+)*(`{3,}|~{3,})(.*)$/gmu;

/** Returns the marker of the code fence that is open after `text`, given the one that is open before it. */
function openFence(text: string, before: string | null): string | null {
  let open = before;
  for (const [, marker = "", rest = ""] of text.matchAll(FENCE_LINE)) {
    if (open !== null) {
      if (marker.startsWith(open) && rest.trim() === "") open = null;
      continue;
    }
    if (marker.startsWith("~") || !rest.includes("`")) open = marker;
  }
  return open;
}

interface TextPart {
  readonly partId: string;
  readonly stepId: string;
  readonly position: number;
  readonly phase: NativeTextPhase;
  /** The engine copies a joined text to search it, so the pieces are only joined to publish them. */
  pieces: string[];
  trailingCarriageReturn: boolean;
  /** Marker of the code fence that is open after the last whole paragraph. */
  fence: string | null;
  /** Whole paragraphs since that fence opened. A piece of a code block does not parse as code. */
  fenced: string;
  /** Whole paragraphs that wait for the end of the join window. */
  ready: string;
}

export function createNativeOutputPublisher(options: {
  readonly threadId: string;
  readonly turnId: string;
  readonly generation: number;
  readonly requestId: string;
  readonly attemptId: string;
  readonly run?: number;
  readonly mode: "paragraph" | "complete";
  readonly publish: NativeOutputSink;
  readonly now?: () => number;
  readonly recoveryFrontier?: NativeOutputFrontier;
  readonly previousAttemptId?: string;
}) {
  let attemptId = options.attemptId;
  let sequence = 0;
  let position = options.recoveryFrontier?.position ?? 0;
  let ordinal = options.recoveryFrontier?.ordinal ?? 0;
  let settled = false;
  let currentStepId = `${options.requestId}:step:0`;
  let parts: TextPart[] = [];
  const activityPositions = new Map<string, number>();
  let publicationTail: Promise<NativeOutputPublication> = Promise.resolve(Result.ok(undefined));
  let joinWindow: ReturnType<typeof setTimeout> | undefined;

  function emit(payload: NativeOutputPayload): void {
    if (payload.type !== "text") publishReady();
    sequence += 1;
    ordinal += 1;
    const event: NativeOutputEvent = {
      threadId: options.threadId,
      turnId: options.turnId,
      generation: options.generation,
      requestId: options.requestId,
      attemptId,
      ...(options.run === undefined ? {} : { run: options.run }),
      sequence,
      ordinal,
      eventId: nativeOutputEventId(options.requestId, attemptId, sequence),
      occurredAt: (options.now ?? Date.now)(),
      payload,
    };
    const previous = publicationTail;
    async function publishAfterPrevious(): Promise<NativeOutputPublication> {
      const result = await previous;
      return result.andThenAsync(publishEvent);
    }
    async function publishEvent(): Promise<NativeOutputPublication> {
      return options.publish(event);
    }
    // A failure fences later events, including terminal events, until this attempt is recovered.
    publicationTail = publishAfterPrevious();
  }

  function publishPart(part: TextPart, text: string, incomplete: boolean): void {
    if (text.length === 0) return;
    emit({
      type: "text",
      partId: part.partId,
      stepId: part.stepId,
      position: part.position,
      phase: part.phase,
      text,
      incomplete,
    });
  }

  function takeText(part: TextPart): string {
    const text = part.pieces.join("");
    part.pieces = [];
    return text;
  }

  /** Text that ends outside a join window goes out at once and opens one. */
  function publishReady(): void {
    for (const part of parts) {
      if (part.ready.length === 0) continue;
      publishPart(part, part.ready, false);
      part.ready = "";
      clearTimeout(joinWindow);
      joinWindow = setTimeout(endJoinWindow, JOIN_WINDOW_MS);
    }
  }

  function endJoinWindow(): void {
    joinWindow = undefined;
    publishReady();
  }

  function finishParagraph(part: TextPart): void {
    const paragraph = takeText(part);
    part.fence = openFence(paragraph, part.fence);
    part.fenced += paragraph;
    if (part.fence !== null && part.fenced.length < FENCE_LIMIT) return;
    part.ready += part.fenced;
    part.fenced = "";
    if (part.ready.length >= JOIN_LIMIT) publishReady();
  }

  function finishNormalization(part: TextPart): void {
    if (!part.trailingCarriageReturn) return;
    part.pieces.push("\r");
    part.trailingCarriageReturn = false;
  }

  function flushPart(part: TextPart, incomplete: boolean): void {
    finishNormalization(part);
    const paragraphs = part.ready + part.fenced;
    const rest = takeText(part);
    part.ready = "";
    part.fenced = "";
    publishPart(part, paragraphs + rest, incomplete && rest.length > 0);
  }

  function textStart(input: {
    readonly partId: string;
    readonly stepId: string;
    readonly phase?: NativeTextPhase;
  }): void {
    if (settled || parts.some((part) => part.partId === input.partId)) return;
    currentStepId = input.stepId;
    position += 1;
    parts.push({
      ...input,
      phase: input.phase ?? "unspecified",
      position,
      pieces: [],
      trailingCarriageReturn: false,
      fence: null,
      fenced: "",
      ready: "",
    });
  }

  function textDelta(partId: string, delta: string): void {
    if (settled) return;
    const part = parts.find((entry) => entry.partId === partId);
    if (!part) return;
    let input = part.trailingCarriageReturn ? `\r${delta}` : delta;
    part.trailingCarriageReturn = input.endsWith("\r");
    if (part.trailingCarriageReturn) input = input.slice(0, -1);
    const added = input.replaceAll("\r\n", "\n");
    if (added.length === 0) return;
    if (options.mode !== "paragraph") {
      part.pieces.push(added);
      return;
    }
    // The earlier text holds no blank line, so only its last character can belong to one.
    const last = part.pieces.at(-1)?.at(-1) ?? "";
    const searched = last + added;
    let start = last.length;
    let delimiter = searched.indexOf("\n\n");
    while (delimiter !== -1) {
      const end = delimiter + 2;
      part.pieces.push(searched.slice(start, end));
      finishParagraph(part);
      start = end;
      delimiter = searched.indexOf("\n\n", start);
    }
    if (start < searched.length) part.pieces.push(searched.slice(start));
    if (joinWindow === undefined) publishReady();
  }

  function textEnd(partId: string): void {
    if (settled) return;
    const part = parts.find((entry) => entry.partId === partId);
    if (!part) return;
    finishNormalization(part);
    if (options.mode !== "paragraph") return;
    flushPart(part, false);
    parts = parts.filter((entry) => entry !== part);
  }

  function stepEnd(reason: "stop" | "tool-calls" | "length" | "error" | "canceled"): void {
    if (settled) return;
    const incomplete = reason !== "stop" && reason !== "tool-calls";
    for (const part of parts) flushPart(part, incomplete);
    parts = [];
  }

  function activity(
    input: Omit<Extract<NativeOutputPayload, { type: "activity" }>, "type" | "position">,
  ): void {
    if (settled) return;
    // Native agent runtimes can execute tools before returning the enclosing model call.
    if (input.kind === "tool" && input.state === "start") stepEnd("tool-calls");
    currentStepId = input.stepId;
    const key = JSON.stringify([input.stepId, input.activityId]);
    const knownPosition = activityPositions.get(key);
    const activityPosition = knownPosition ?? ++position;
    activityPositions.set(key, activityPosition);
    const payload = { type: "activity" as const, ...input, position: activityPosition };
    // Tool labels double as the detail when the runner didn't send one.
    const labelLimit =
      input.kind === "tool" && !input.detail ? ACTIVITY_LIMITS.detail : ACTIVITY_LIMITS.label;
    if (payload.label) payload.label = payload.label.slice(0, labelLimit);
    if (payload.detail) payload.detail = payload.detail.slice(0, ACTIVITY_LIMITS.detail);
    if (payload.output) payload.output = payload.output.slice(0, ACTIVITY_LIMITS.output);
    emit(payload);
  }

  /** Uses its own step so step resets never remove it. */
  function input(text: string): void {
    if (settled || text.length === 0) return;
    emit({ type: "input", stepId: `${options.requestId}:input`, position: ++position, text });
  }

  function resource(
    input: Omit<Extract<NativeOutputPayload, { type: "resource" }>, "type" | "position">,
  ): Promise<NativeOutputPublication> {
    if (settled)
      return Promise.resolve(
        Result.err(
          new NativeOutputPublishFailed({ message: "Native response has already settled" }),
        ),
      );
    emit({ type: "resource", ...input, position: ++position });
    return publicationTail;
  }

  function compaction(
    input: Omit<Extract<NativeOutputPayload, { type: "compaction" }>, "type" | "position">,
  ): void {
    if (settled) return;
    const key = JSON.stringify(["compaction", input.compactionId]);
    const knownPosition = activityPositions.get(key);
    const activityPosition = knownPosition ?? ++position;
    activityPositions.set(key, activityPosition);
    emit({ type: "compaction", ...input, position: activityPosition });
  }

  function reset(nextAttemptId: string, stepId?: string, textOnly?: true): void {
    if (settled || nextAttemptId === attemptId) return;
    publishReady();
    const previousAttemptId = attemptId;
    attemptId = nextAttemptId;
    sequence = 0;
    parts = [];
    activityPositions.clear();
    emit({
      type: "reset",
      previousAttemptId,
      ...(stepId ? { stepId } : {}),
      ...(textOnly ? { textOnly } : {}),
    });
  }

  function terminal(state: "complete" | "failed" | "canceled"): Promise<NativeOutputPublication> {
    if (settled) return publicationTail;
    stepEnd(state === "complete" ? "stop" : "error");
    settled = true;
    emit({ type: "terminal", state });
    clearTimeout(joinWindow);
    return publicationTail;
  }

  function captureBarrier(): Promise<NativeOutputPublication> {
    publishReady();
    return publicationTail;
  }

  function hasPendingText(): boolean {
    return parts.some(
      (part) => part.pieces.length > 0 || part.trailingCarriageReturn || part.fenced.length > 0,
    );
  }

  function captureCheckpoint(): {
    readonly frontier: NativeOutputFrontier;
    readonly barrier: Promise<NativeOutputPublication>;
  } {
    publishReady();
    return { frontier: { ordinal, position }, barrier: publicationTail };
  }

  if (options.previousAttemptId) {
    emit({
      type: "reset",
      previousAttemptId: options.previousAttemptId,
      retainThroughOrdinal: options.recoveryFrontier?.ordinal ?? 0,
    });
  }

  return {
    model: (
      spec: string,
      reasoning?: Extract<NativeOutputPayload, { type: "model" }>["reasoning"],
    ) => {
      if (!settled) emit({ type: "model", spec, reasoning });
    },
    hasPendingText,
    currentStepId: () => currentStepId,
    resource,
    input,
    captureCheckpoint,
    textStart,
    textDelta,
    textEnd,
    stepEnd,
    activity,
    compaction,
    reset,
    terminal,
    captureBarrier,
  };
}

export type NativeOutputPublisher = ReturnType<typeof createNativeOutputPublisher>;

export function createNativeBusOutputSink(bus: LilacBus): NativeOutputSink {
  return async (event) => {
    const result = await bus.publish(lilacEventTypes.EvtNativeOutput, event);
    return result
      .map(() => undefined)
      .mapError(
        () =>
          new NativeOutputPublishFailed({
            message: "Native output publication failed",
          }),
      );
  };
}
