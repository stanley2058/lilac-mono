import { createHash } from "node:crypto";
import type {
  DisplayMessage,
  DisplayPart,
  LiveUpdate,
  ReadyTurnSlot,
} from "@stanley2058/lilac-client-protocol";
import type { NativeOutputEvent, NativeOutputPayload } from "@stanley2058/lilac-event-bus";

import type {
  NativeOutputProjectionState,
  NativePartProvenance,
} from "@stanley2058/lilac-native-store/output-projection-codec";

interface ProjectedTurn {
  readonly slot: ReadyTurnSlot;
  readonly changes: LiveUpdate["changes"];
}

type ActivityPart = Extract<DisplayPart, { type: "data-activity" }>;
type ActivityPayload = Omit<
  Extract<NativeOutputPayload, { type: "activity" }>,
  "type" | "position" | "activityId" | "stepId"
>;
type PositionedPayload = Extract<NativeOutputPayload, { position: number }>;
const TEXT_PART_LIMIT = 8_192;
export const ACTIVITY_LIMITS = { label: 256, detail: 8_192, output: 4_096 } as const;
const RESOURCE_NAME_LIMIT = 512;

function digest(value: string): string {
  return createHash("sha256").update(value).digest("hex").slice(0, 24);
}

function attemptPrefix(requestId: string, attemptId: string): string {
  return `np_${digest(JSON.stringify([requestId, attemptId]))}_`;
}

function stepIdentity(payload: PositionedPayload): string {
  if (payload.type === "compaction") return "compaction";
  return payload.stepId;
}

function messageIdentity(event: NativeOutputEvent, payload: PositionedPayload): string {
  return `${attemptPrefix(event.requestId, event.attemptId)}${digest(stepIdentity(payload))}_${String(payload.position).padStart(16, "0")}_${digest(payload.type)}`;
}

function existingActivityMessage(
  slot: ReadyTurnSlot,
  payload: PositionedPayload,
): string | undefined {
  if (payload.type !== "activity") return undefined;
  const activityId = digest(payload.activityId);
  return slot.messages.find((message) =>
    message.parts.some(
      (part) =>
        part.type === "data-activity" && part.id === activityId && part.data.kind === payload.kind,
    ),
  )?.id;
}

function messagePosition(message: DisplayMessage): number | undefined {
  const match = /^np_[a-f0-9]{24}_[a-f0-9]{24}_(\d{16})_[a-f0-9]{24}$/.exec(message.id);
  return match?.[1] === undefined ? undefined : Number(match[1]);
}

function createMessage(event: NativeOutputEvent, payload: PositionedPayload): DisplayMessage {
  if (payload.type === "input")
    return {
      id: messageIdentity(event, payload),
      role: "user",
      metadata: { createdAt: Math.floor(event.occurredAt), inputMode: "steer" },
      parts: [],
    };
  const metadata: NonNullable<DisplayMessage["metadata"]> = {
    createdAt: Math.floor(event.occurredAt),
    authorId: "lilac",
  };
  if (payload.type === "text" && payload.phase !== "final_answer") metadata.phase = "commentary";
  if (payload.type === "text" && payload.phase === "final_answer") metadata.phase = "final";
  return { id: messageIdentity(event, payload), role: "assistant", metadata, parts: [] };
}

function insertMessage(
  projection: ProjectedTurn,
  event: NativeOutputEvent,
  payload: PositionedPayload,
): ProjectedTurn {
  const message = createMessage(event, payload);
  const before = projection.slot.messages.findIndex((item) => {
    const position = messagePosition(item);
    return position !== undefined && position > payload.position;
  });
  const beforeMessageId = projection.slot.messages[before]?.id;
  const index = before === -1 ? projection.slot.messages.length : before;
  return {
    slot: { ...projection.slot, messages: projection.slot.messages.toSpliced(index, 0, message) },
    changes: [
      ...projection.changes,
      {
        kind: "append-message",
        turnId: projection.slot.turnId,
        position: projection.slot.position,
        message,
        ...(beforeMessageId ? { beforeMessageId } : {}),
      },
    ],
  };
}

function updatePart(
  projection: ProjectedTurn,
  messageId: string,
  partIndex: number,
  part: DisplayPart,
): ProjectedTurn {
  const index = projection.slot.messages.findIndex((message) => message.id === messageId);
  const message = projection.slot.messages[index];
  if (!message) return projection;
  const parts = [...message.parts];
  parts[partIndex] = part;
  return {
    slot: {
      ...projection.slot,
      messages: projection.slot.messages.with(index, { ...message, parts }),
    },
    changes: [
      ...projection.changes,
      {
        kind: "set-part",
        turnId: projection.slot.turnId,
        position: projection.slot.position,
        messageId,
        partIndex,
        part,
      },
    ],
  };
}

function appendTextPart(
  projection: ProjectedTurn,
  messageId: string,
  partIndex: number,
  text: string,
): ProjectedTurn {
  const index = projection.slot.messages.findIndex((message) => message.id === messageId);
  const message = projection.slot.messages[index];
  const part = message?.parts[partIndex];
  if (!message || part?.type !== "text") return projection;
  return {
    slot: {
      ...projection.slot,
      messages: projection.slot.messages.with(index, {
        ...message,
        parts: message.parts.with(partIndex, { ...part, text: part.text + text }),
      }),
    },
    changes: [
      ...projection.changes,
      {
        kind: "append-text",
        turnId: projection.slot.turnId,
        position: projection.slot.position,
        messageId,
        partIndex,
        text,
      },
    ],
  };
}

function textSliceEnd(text: string, available: number): number {
  const end = Math.min(text.length, available);
  if (end === text.length || end === 0) return end;
  const character = text.charCodeAt(end - 1);
  return character >= 0xd800 && character <= 0xdbff ? end - 1 : end;
}

/** Clients refuse a longer name, and a stored message that has one cannot be read again. */
export function cutResourceName(filename: string): string {
  return filename.slice(0, textSliceEnd(filename, RESOURCE_NAME_LIMIT));
}

function appendableTextEnd(message: DisplayMessage, remaining: string): number {
  const lastPart = message.parts.at(-1);
  if (lastPart?.type !== "text" || lastPart.text.length >= TEXT_PART_LIMIT) return 0;
  return textSliceEnd(remaining, TEXT_PART_LIMIT - lastPart.text.length);
}

function projectText(projection: ProjectedTurn, messageId: string, text: string): ProjectedTurn {
  let projected = projection;
  let remaining = text;
  while (remaining.length > 0) {
    const message = projected.slot.messages.find((item) => item.id === messageId);
    if (!message) return projected;
    const appendEnd = appendableTextEnd(message, remaining);
    const end = appendEnd > 0 ? appendEnd : textSliceEnd(remaining, TEXT_PART_LIMIT);
    const chunk = remaining.slice(0, end);
    projected =
      appendEnd > 0
        ? appendTextPart(projected, messageId, message.parts.length - 1, chunk)
        : updatePart(projected, messageId, message.parts.length, { type: "text", text: chunk });
    remaining = remaining.slice(end);
  }
  return projected;
}

function projectActivity(
  projection: ProjectedTurn,
  messageId: string,
  payload: Extract<NativeOutputPayload, { type: "activity" }>,
): ProjectedTurn {
  const previous = projection.slot.messages.find((message) => message.id === messageId)?.parts[0];
  const previousLabel = previous?.type === "data-activity" ? previous.data.label : undefined;
  return updatePart(projection, messageId, 0, {
    type: "data-activity",
    id: digest(payload.activityId),
    data: activityPartData(payload, previousLabel),
  });
}

export function activityPartData(
  payload: ActivityPayload,
  previousLabel?: string,
): ActivityPart["data"] {
  return {
    kind: payload.kind,
    label: (
      payload.label ??
      previousLabel ??
      (payload.kind === "thinking" ? "Thinking" : "Tool call")
    ).slice(0, ACTIVITY_LIMITS.label),
    state: payload.state === "start" ? "running" : payload.state,
    ...activityDetail(payload),
    ...(payload.output === undefined
      ? {}
      : { output: payload.output.slice(0, ACTIVITY_LIMITS.output) }),
    ...(payload.exitCode === undefined ? {} : { exitCode: payload.exitCode }),
    ...(payload.file === undefined || payload.file.path.length > 4096
      ? {}
      : { file: payload.file }),
    ...(payload.durationMs === undefined ? {} : { durationMs: payload.durationMs }),
  };
}

function activityDetail(payload: ActivityPayload): {
  detail?: string;
} {
  if (payload.detail) return { detail: payload.detail.slice(0, ACTIVITY_LIMITS.detail) };
  if (payload.kind === "tool" && payload.label)
    return { detail: payload.label.slice(0, ACTIVITY_LIMITS.detail) };
  return {};
}

function projectCompaction(
  projection: ProjectedTurn,
  messageId: string,
  payload: Extract<NativeOutputPayload, { type: "compaction" }>,
): ProjectedTurn {
  const previous = projection.slot.messages.find((message) => message.id === messageId)?.parts[0];
  const priorData = previous?.type === "data-compaction" ? previous.data : {};
  return updatePart(projection, messageId, 0, {
    type: "data-compaction",
    id: digest(payload.compactionId),
    data: {
      ...priorData,
      state: payload.state === "start" ? "running" : payload.state,
      ...(payload.beforeCount === undefined ? {} : { beforeCount: payload.beforeCount }),
      ...(payload.afterCount === undefined ? {} : { afterCount: payload.afterCount }),
    },
  });
}

function resetAttempt(
  slot: ReadyTurnSlot,
  event: NativeOutputEvent,
  payload: Extract<NativeOutputPayload, { type: "reset" }>,
): ProjectedTurn {
  const prefix = attemptPrefix(event.requestId, payload.previousAttemptId);
  const selectedPrefix =
    payload.stepId === undefined ? prefix : `${prefix}${digest(payload.stepId)}_`;
  const matches = (message: DisplayMessage) =>
    message.id.startsWith(selectedPrefix) &&
    (!payload.textOnly || message.parts.some((part) => part.type === "text"));
  const removed = slot.messages.filter(matches);
  return {
    slot: {
      ...slot,
      messages: slot.messages.filter((message) => !matches(message)),
    },
    changes: removed.map((message) => ({
      kind: "remove-message",
      turnId: slot.turnId,
      position: slot.position,
      messageId: message.id,
    })),
  };
}

/** A schedule card arrives with the first output and leaves when that output is withdrawn. */
function removeLoneScheduleCard(output: ProjectedTurn): ProjectedTurn {
  const { slot, changes } = output;
  const [card] = slot.messages;
  if (
    slot.messages.length !== 1 ||
    card?.role !== "system" ||
    card.parts[0]?.type !== "data-schedule"
  )
    return output;
  return {
    slot: { ...slot, messages: [] },
    changes: [
      ...changes,
      { kind: "remove-message", turnId: slot.turnId, position: slot.position, messageId: card.id },
    ],
  };
}

function settleTurn(
  slot: ReadyTurnSlot,
  event: NativeOutputEvent,
  state: "complete" | "failed" | "canceled",
): ProjectedTurn {
  const settledAt = Math.floor(event.occurredAt);
  return {
    slot: { ...slot, state, settledAt },
    changes: [
      { kind: "turn-state", turnId: slot.turnId, position: slot.position, state, settledAt },
    ],
  };
}

function projectEvent(slot: ReadyTurnSlot, event: NativeOutputEvent): ProjectedTurn {
  const payload = event.payload;
  if (payload.type === "model") return { slot, changes: [] };
  if (payload.type === "reset") return removeLoneScheduleCard(resetAttempt(slot, event, payload));
  if (payload.type === "terminal") return settleTurn(slot, event, payload.state);
  const startedAt = slot.startedAt ?? Math.floor(event.occurredAt);
  let projection: ProjectedTurn =
    slot.startedAt === undefined
      ? {
          slot: { ...slot, startedAt },
          changes: [
            {
              kind: "turn-state",
              turnId: slot.turnId,
              position: slot.position,
              state: slot.state ?? "running",
              startedAt,
            },
          ],
        }
      : { slot, changes: [] };
  const messageId = existingActivityMessage(slot, payload) ?? messageIdentity(event, payload);
  if (!slot.messages.some((message) => message.id === messageId))
    projection = insertMessage(projection, event, payload);
  switch (payload.type) {
    case "resource":
      return updatePart(projection, messageId, 0, {
        type: "data-resource",
        id: payload.resourceId,
        data: {
          resourceId: payload.resourceId,
          name: cutResourceName(payload.filename),
          mediaType: payload.mediaType,
          size: payload.size,
          state: "ready",
        },
      });
    case "text":
    case "input":
      return projectText(projection, messageId, payload.text);
    case "activity":
      return projectActivity(projection, messageId, payload);
    case "compaction":
      return projectCompaction(projection, messageId, payload);
  }
}

export interface NativeOutputProjection extends ProjectedTurn {
  readonly projection: NativeOutputProjectionState;
}

function recordPart(
  parts: NativePartProvenance[],
  partIndex: number,
  part: DisplayPart,
  ordinal: number,
  incomplete: boolean,
): NativePartProvenance[] {
  const previous = parts.find((entry) => entry.partIndex === partIndex);
  if (part.type === "text")
    return [
      ...parts.filter((entry) => entry.partIndex !== partIndex),
      {
        kind: "text",
        partIndex,
        createdOrdinal: ordinal,
        ...(incomplete ? { incomplete: true } : {}),
      },
    ];
  const versions = previous?.kind === "data" ? previous.versions : [];
  return [
    ...parts.filter((entry) => entry.partIndex !== partIndex),
    { kind: "data", partIndex, versions: [...versions, { ordinal, part }] },
  ];
}

function recordAppendText(
  parts: NativePartProvenance[],
  partIndex: number,
  priorLength: number,
  appendedLength: number,
  ordinal: number,
  incomplete: boolean,
): NativePartProvenance[] {
  const previous = parts.find((entry) => entry.partIndex === partIndex);
  if (previous?.kind !== "text") return parts;
  const baseSegments = previous.segments ?? [
    {
      ordinal: previous.createdOrdinal,
      length: priorLength,
      ...(previous.incomplete ? { incomplete: true } : {}),
    },
  ];
  const segments = [
    ...baseSegments,
    { ordinal, length: appendedLength, ...(incomplete ? { incomplete: true } : {}) },
  ];
  const anyIncomplete = previous.incomplete === true || incomplete;
  return [
    ...parts.filter((entry) => entry.partIndex !== partIndex),
    {
      kind: "text",
      partIndex,
      createdOrdinal: previous.createdOrdinal,
      ...(anyIncomplete ? { incomplete: true } : {}),
      segments,
    },
  ];
}

function recordAppendTextChange(
  messages: NativeOutputProjectionState["messages"],
  priorSlot: ReadyTurnSlot,
  change: Extract<LiveUpdate["changes"][number], { kind: "append-text" }>,
  ordinal: number,
  incomplete: boolean,
): NativeOutputProjectionState["messages"] {
  const priorPart = priorSlot.messages.find((item) => item.id === change.messageId)?.parts[
    change.partIndex
  ];
  const priorLength = priorPart?.type === "text" ? priorPart.text.length : 0;
  return messages.map((message) =>
    message.messageId === change.messageId
      ? {
          ...message,
          createdOrdinal: Math.min(message.createdOrdinal, ordinal),
          parts: recordAppendText(
            message.parts,
            change.partIndex,
            priorLength,
            change.text.length,
            ordinal,
            incomplete,
          ),
        }
      : message,
  );
}

function recordProjection(
  prior: NativeOutputProjectionState,
  priorSlot: ReadyTurnSlot,
  changes: LiveUpdate["changes"],
  event: NativeOutputEvent,
): NativeOutputProjectionState {
  const ordinal = event.ordinal;
  const incomplete = event.payload.type === "text" && event.payload.incomplete;
  let messages = prior.messages;
  for (const change of changes) {
    if (change.kind === "append-message") {
      messages = [
        ...messages,
        {
          messageId: change.message.id,
          createdOrdinal: ordinal,
          parts: [],
          initialPhase: change.message.metadata?.phase,
          unspecifiedPhase: event.payload.type === "text" && event.payload.phase === "unspecified",
        },
      ];
      continue;
    }
    if (change.kind === "remove-message") {
      messages = messages.filter((message) => message.messageId !== change.messageId);
      continue;
    }
    if (change.kind === "append-text") {
      messages = recordAppendTextChange(messages, priorSlot, change, ordinal, incomplete);
      continue;
    }
    if (change.kind !== "set-part") continue;
    messages = messages.map((message) =>
      message.messageId === change.messageId
        ? {
            ...message,
            createdOrdinal: Math.min(message.createdOrdinal, ordinal),
            parts: recordPart(message.parts, change.partIndex, change.part, ordinal, incomplete),
          }
        : message,
    );
  }
  return {
    ...prior,
    ...(event.payload.type === "terminal" ? { completedRun: event.run ?? 0 } : {}),
    messages: recordLinkedUploads(messages, event),
  };
}

function recordLinkedUploads(
  messages: NativeOutputProjectionState["messages"],
  event: NativeOutputEvent,
) {
  const { payload, ordinal } = event;
  if (payload.type !== "text" || !payload.linkedUploadIds?.length) return messages;
  const messageId = messageIdentity(event, payload);
  const ids = payload.linkedUploadIds;
  return messages.map((entry) => {
    if (entry.messageId !== messageId) return entry;
    const previous = entry.linkedUploads ?? [];
    const known = new Set(previous.map((link) => link.id));
    const added = ids.filter((id) => !known.has(id));
    return { ...entry, linkedUploads: [...previous, ...added.map((id) => ({ id, ordinal }))] };
  });
}

function retainedPart(
  part: NativePartProvenance,
  ordinal: number,
): NativePartProvenance | undefined {
  if (part.kind === "text") {
    if (!part.segments) return part.createdOrdinal <= ordinal ? part : undefined;
    const segments = part.segments.filter((segment) => segment.ordinal <= ordinal);
    const first = segments[0];
    if (!first) return undefined;
    const incomplete = segments.some((segment) => segment.incomplete === true);
    return {
      kind: "text",
      partIndex: part.partIndex,
      createdOrdinal: first.ordinal,
      ...(incomplete ? { incomplete: true } : {}),
      ...(segments.length > 1 ? { segments } : {}),
    };
  }
  const versions = part.versions.filter((version) => version.ordinal <= ordinal);
  if (versions.length === 0) return undefined;
  return { ...part, versions };
}

function sliceRetainedText(
  text: string,
  segments: NonNullable<Extract<NativePartProvenance, { kind: "text" }>["segments"]>,
  ordinal: number,
): string | undefined {
  let offset = 0;
  let dropped = false;
  let kept = "";
  for (const segment of segments) {
    const end = offset + segment.length;
    if (segment.ordinal <= ordinal) kept += text.slice(offset, end);
    else dropped = true;
    offset = end;
  }
  return dropped ? kept : undefined;
}

function rollbackRetainedPart(
  output: ProjectedTurn,
  message: DisplayMessage,
  provenance: NativeOutputProjectionState["messages"][number],
  part: NativePartProvenance,
  ordinal: number,
): ProjectedTurn {
  const previous = provenance.parts.find((entry) => entry.partIndex === part.partIndex);
  if (part.kind === "text") {
    if (previous?.kind !== "text" || !previous.segments) return output;
    const current = message.parts[part.partIndex];
    if (current?.type !== "text") return output;
    const retainedText = sliceRetainedText(current.text, previous.segments, ordinal);
    if (retainedText === undefined || retainedText === current.text) return output;
    return updatePart(output, message.id, part.partIndex, { type: "text", text: retainedText });
  }
  const last = part.versions.at(-1);
  if (!last) return output;
  if (previous?.kind === "data" && previous.versions.length === part.versions.length) return output;
  return updatePart(output, message.id, part.partIndex, last.part);
}

function rollbackToFrontier(
  slot: ReadyTurnSlot,
  prior: NativeOutputProjectionState,
  ordinal: number,
  requestCanceled: boolean,
): NativeOutputProjection {
  let output: ProjectedTurn = { slot, changes: [] };
  const messages: NativeOutputProjectionState["messages"] = [];
  for (const provenance of prior.messages) {
    const index = output.slot.messages.findIndex((message) => message.id === provenance.messageId);
    const message = output.slot.messages[index];
    if (!message) continue;
    if (provenance.createdOrdinal > ordinal) {
      output = {
        slot: { ...output.slot, messages: output.slot.messages.toSpliced(index, 1) },
        changes: [
          ...output.changes,
          {
            kind: "remove-message",
            turnId: slot.turnId,
            position: slot.position,
            messageId: message.id,
          },
        ],
      };
      continue;
    }
    const parts = provenance.parts.flatMap((part) => {
      const kept = retainedPart(part, ordinal);
      return kept ? [kept] : [];
    });
    const length = parts.reduce((max, part) => Math.max(max, part.partIndex + 1), 0);
    if (message.parts.length > length) {
      output = {
        slot: {
          ...output.slot,
          messages: output.slot.messages.with(index, {
            ...message,
            parts: message.parts.slice(0, length),
          }),
        },
        changes: [
          ...output.changes,
          {
            kind: "truncate-parts",
            turnId: slot.turnId,
            position: slot.position,
            messageId: message.id,
            length,
          },
        ],
      };
    }
    for (const part of parts) {
      output = rollbackRetainedPart(output, message, provenance, part, ordinal);
    }
    output = updateMetadata(output, message.id, {
      ...(provenance.initialPhase ? { phase: provenance.initialPhase } : {}),
      incomplete: parts.some((part) => part.kind === "text" && part.incomplete === true),
    });
    messages.push({
      ...provenance,
      parts,
      ...(provenance.linkedUploads
        ? {
            linkedUploads: provenance.linkedUploads.filter((link) => link.ordinal <= ordinal),
          }
        : {}),
    });
  }
  output = removeLoneScheduleCard(output);
  if (requestCanceled) {
    const { turnId, position, settledAt } = slot;
    return {
      slot: { ...output.slot, state: "canceled" },
      changes: [
        ...output.changes,
        { kind: "turn-state", turnId, position, state: "canceled", settledAt },
      ],
      projection: { ...prior, messages },
    };
  }
  const { settledAt: _settledAt, ...runningSlot } = output.slot;
  return {
    slot: { ...runningSlot, state: "running" },
    changes: [
      ...output.changes,
      { kind: "turn-state", turnId: slot.turnId, position: slot.position, state: "running" },
    ],
    projection: { ...prior, messages },
  };
}

function updateMetadata(
  projection: ProjectedTurn,
  messageId: string,
  metadata: { phase?: "commentary" | "final"; incomplete?: boolean },
): ProjectedTurn {
  const index = projection.slot.messages.findIndex((message) => message.id === messageId);
  const message = projection.slot.messages[index];
  if (!message) return projection;
  const phaseChanged = metadata.phase !== undefined && metadata.phase !== message.metadata?.phase;
  const incompleteChanged =
    metadata.incomplete !== undefined &&
    metadata.incomplete !== (message.metadata?.incomplete ?? false);
  if (!phaseChanged && !incompleteChanged) return projection;
  const patch = {
    ...(phaseChanged ? { phase: metadata.phase } : {}),
    ...(incompleteChanged ? { incomplete: metadata.incomplete } : {}),
  };
  return {
    slot: {
      ...projection.slot,
      messages: projection.slot.messages.with(index, {
        ...message,
        metadata: { ...message.metadata, ...patch },
      }),
    },
    changes: [
      ...projection.changes,
      {
        kind: "message-meta",
        turnId: projection.slot.turnId,
        position: projection.slot.position,
        messageId,
        metadata: patch,
      },
    ],
  };
}

function splitBySteer(messages: readonly DisplayMessage[]): DisplayMessage[][] {
  const segments: DisplayMessage[][] = [[]];
  for (const message of messages) {
    if (message.role === "user" && message.metadata?.inputMode === "steer") {
      segments.push([]);
      continue;
    }
    segments.at(-1)!.push(message);
  }
  return segments;
}

function normalizeSegmentFinalPhase(
  projection: ProjectedTurn,
  segment: readonly DisplayMessage[],
  unspecified: ReadonlySet<string>,
  trailingOnly: boolean,
): ProjectedTurn {
  if (
    segment.some(
      (message) =>
        message.role === "assistant" &&
        message.metadata?.phase === "final" &&
        !message.metadata.inputId,
    )
  )
    return projection;
  let candidates = segment;
  if (trailingOnly) {
    const lastActivity = segment.findLastIndex((message) =>
      message.parts.some((part) => part.type === "data-activity"),
    );
    candidates = segment.slice(lastActivity + 1);
  }
  const last = candidates.findLast(
    (message) => unspecified.has(message.id) && message.parts.some((part) => part.type === "text"),
  );
  return last ? updateMetadata(projection, last.id, { phase: "final" }) : projection;
}

function normalizeFinalPhase(
  projection: ProjectedTurn,
  prior: NativeOutputProjectionState,
): ProjectedTurn {
  const unspecified = new Set(
    prior.messages
      .filter((message) => message.unspecifiedPhase)
      .map((message) => message.messageId),
  );
  if (unspecified.size === 0) return projection;
  const segments = splitBySteer(projection.slot.messages);
  let output = projection;
  for (const [index, segment] of segments.entries()) {
    output = normalizeSegmentFinalPhase(output, segment, unspecified, index < segments.length - 1);
  }
  return output;
}

export function projectNativeOutput(
  slot: ReadyTurnSlot,
  event: NativeOutputEvent,
  prior: NativeOutputProjectionState = { version: 1, messages: [] },
  requestCanceled = false,
): NativeOutputProjection {
  if (slot.turnId !== event.turnId) return { slot, changes: [], projection: prior };
  if (event.payload.type === "reset" && event.payload.retainThroughOrdinal !== undefined)
    return rollbackToFrontier(
      slot,
      requestCanceled ? { ...prior, completedRun: event.run ?? 0 } : prior,
      event.payload.retainThroughOrdinal,
      requestCanceled,
    );
  if (event.payload.type === "text" && event.payload.text.length === 0)
    return { slot, changes: [], projection: prior };
  let output = projectEvent(slot, event);
  if (event.payload.type === "text" && event.payload.incomplete)
    output = updateMetadata(output, messageIdentity(event, event.payload), { incomplete: true });
  if (event.payload.type === "terminal" && event.payload.state === "complete")
    output = normalizeFinalPhase(output, prior);
  return { ...output, projection: recordProjection(prior, slot, output.changes, event) };
}
