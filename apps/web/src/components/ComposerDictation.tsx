import { memo, useEffect, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { useStore } from "zustand";
import { AudioLines, Check, CircleAlert, Mic, Plus, RotateCcw, Type, X } from "lucide-react";
import type { NativeClient } from "@stanley2058/lilac-client";
import { queryNativeRPC, useNativeOnline, voiceStatusKey } from "../queries";
import {
  preferredVoiceMode,
  rememberVoiceMode,
  voiceModeLabels,
  voiceModeAvailable,
  type VoiceMode,
  type Dictation,
  type DictationPhase,
} from "../voice-dictation";
import { IconButton } from "./ui";
import { Button } from "./ui/button";
import { LoadingSpinner } from "./ui/loading-spinner";
import { WorkingText } from "./ui/working-text";

type ComposerDictationProps = {
  client?: NativeClient;
  dictation: Dictation;
  disabled: boolean;
  attachmentDisabled?: boolean;
};

/** The composer's voice input button, replaced by a status pill while dictation runs. */
export function ComposerDictation(props: ComposerDictationProps) {
  if (props.client) return <ConnectedDictation {...props} client={props.client} />;
  return <DictationControl {...props} />;
}

function ConnectedDictation(props: ComposerDictationProps & { client: NativeClient }) {
  const { client, dictation } = props;
  const online = useNativeOnline(client);
  const status = useQuery({
    queryKey: voiceStatusKey,
    enabled: online,
    staleTime: 60_000,
    queryFn: ({ signal }) => queryNativeRPC(client, (rpc) => rpc.voice.status({}, { signal })),
  });
  useEffect(() => {
    if (status.data) dictation.configure(status.data);
  }, [dictation, status.data]);
  return <DictationControl {...props} />;
}

const DictationControl = memo(function DictationControl({
  client,
  dictation,
  disabled,
  attachmentDisabled,
}: ComposerDictationProps) {
  const state = useStore(dictation.store);
  const [returning, setReturning] = useState(false);
  if (state.phase !== "idle" && !returning) setReturning(true);
  if (state.phase === "idle") {
    const available = state.status?.transcription || (!!client && !attachmentDisabled);
    return (
      <IconButton
        label="Voice input"
        tooltip={available ? "Voice input" : "Voice input is unavailable here"}
        className="rounded-full"
        // Only after dictation, so the mic does not animate in on first render.
        data-dictation-return={returning ? "mic" : undefined}
        disabled={disabled || !available}
        // Keeps the editor selection, which marks where the transcript goes.
        onMouseDown={(event) => event.preventDefault()}
        onClick={() => void dictation.start(preferredVoiceMode())}
      >
        <Mic />
      </IconButton>
    );
  }
  return (
    <DictationPill
      phase={state}
      transcription={!!state.status?.transcription}
      attachmentDisabled={disabled || !!attachmentDisabled}
      onMode={(mode) => {
        dictation.selectMode(mode);
        rememberVoiceMode(mode);
      }}
      onStop={dictation.stop}
      onUseAudio={dictation.useAudio}
      onCancel={dictation.cancel}
      onRetry={dictation.retry}
      onSkip={dictation.skipCleanup}
    />
  );
});

export type DictationPillProps = {
  phase: DictationPhase;
  transcription: boolean;
  attachmentDisabled: boolean;
  onMode: (mode: VoiceMode) => void;
  onStop: () => void;
  onUseAudio: () => void;
  onCancel: () => void;
  onRetry: () => void;
  onSkip: () => void;
};

export const DictationPill = memo(function DictationPill(props: DictationPillProps) {
  const { phase } = props;
  return (
    <div
      role="group"
      aria-label="Voice input"
      data-ui="composer-dictation-pill"
      data-phase={phase.phase}
      className={
        phase.phase === "recording"
          ? "flex min-w-0 w-full max-w-sm items-center gap-1 @lg:w-72"
          : "flex h-9 min-w-0 max-w-full items-center gap-1 rounded-full bg-surface-hover pr-1 text-sm"
      }
      onMouseDown={(event) => event.preventDefault()}
    >
      <IconButton
        label={phase.phase === "error" ? "Discard recording" : "Cancel voice input"}
        className={phase.phase === "recording" ? "size-11 rounded-full" : "rounded-full"}
        onClick={props.onCancel}
      >
        <X className={phase.phase === "recording" ? "size-5" : undefined} />
      </IconButton>
      <DictationBody {...props} />
    </div>
  );
});

function DictationBody(props: DictationPillProps) {
  const { phase } = props;
  switch (phase.phase) {
    case "recording":
      return (
        <>
          <div
            role="group"
            aria-label="Recording output"
            className="relative flex min-w-0 flex-1 rounded-full bg-surface-hover"
          >
            {phase.showMode ? (
              <span
                role="status"
                data-ui="voice-mode-hint"
                className="pointer-events-none absolute bottom-full left-1/2 mb-1 hidden -translate-x-1/2 whitespace-nowrap rounded-lg bg-foreground px-3 py-1.5 text-xs text-background"
              >
                {voiceModeLabels[phase.mode]}
              </span>
            ) : null}
            {modes.map((mode) => (
              <IconButton
                key={mode}
                label={voiceModeLabels[mode]}
                className="h-11 min-w-11 flex-1 gap-0 rounded-full aria-pressed:bg-primary/15 aria-pressed:text-primary aria-pressed:border-primary/60"
                aria-pressed={phase.mode === mode}
                disabled={!voiceModeAvailable(mode, props.transcription, !props.attachmentDisabled)}
                onClick={() => props.onMode(mode)}
              >
                {modeIcons[mode]}
              </IconButton>
            ))}
          </div>
          <IconButton
            label={finishLabels[phase.mode]}
            variant="default"
            className="size-11 rounded-full"
            onClick={props.onStop}
          >
            <Check className="size-5" />
          </IconButton>
        </>
      );
    case "starting":
      return <WorkingText className="truncate pr-2">Starting microphone…</WorkingText>;
    case "waiting":
      return (
        <>
          <WorkingText className="truncate">Waiting…</WorkingText>
          <IconButton
            label="Attach recording"
            className="rounded-full"
            disabled={props.attachmentDisabled}
            onClick={props.onUseAudio}
          >
            <AudioLines />
          </IconButton>
        </>
      );
    case "transcribing":
      return (
        <>
          <LoadingSpinner size={14} />
          <WorkingText className="truncate pr-2">Transcribing…</WorkingText>
        </>
      );
    case "cleaning":
      return (
        <>
          <LoadingSpinner size={14} />
          <WorkingText className="truncate">Cleaning up…</WorkingText>
          <Button variant="ghost" size="sm" className="h-6 rounded-full" onClick={props.onSkip}>
            Skip
          </Button>
        </>
      );
    case "error":
      return (
        <>
          <CircleAlert aria-hidden="true" className="size-4 shrink-0 text-danger" />
          <span className="min-w-0 truncate text-danger" title={phase.message} role="alert">
            {phase.message}
          </span>
          {phase.retryable ? (
            <IconButton
              label={phase.attachment ? "Retry attachment" : "Retry transcription"}
              disabled={phase.attachment ? props.attachmentDisabled : !props.transcription}
              className="rounded-full"
              onClick={props.onRetry}
            >
              <RotateCcw />
            </IconButton>
          ) : (
            <span className="w-1 shrink-0" />
          )}
        </>
      );
    case "idle":
      return null;
  }
}

const modes = ["text", "both", "audio"] as const;
const modeIcons = {
  text: <Type className="size-5" />,
  both: (
    <>
      <Type className="size-4" />
      <Plus className="size-3" />
      <AudioLines className="size-4" />
    </>
  ),
  audio: <AudioLines className="size-5" />,
};
const finishLabels = {
  text: "Insert transcript",
  both: "Insert transcript and attach recording",
  audio: "Attach recording",
};

export function RecordingSignal({ dictation }: { dictation: Dictation }) {
  const startedAt = useStore(dictation.store, (state) =>
    state.phase === "recording" ? state.startedAt : undefined,
  );
  if (startedAt === undefined) return null;
  return <RecordingMeter startedAt={startedAt} subscribe={dictation.subscribeLevel} />;
}

export function RecordingMeter({
  startedAt,
  subscribe,
}: {
  startedAt: number;
  subscribe: (listener: (level: number) => void) => () => void;
}) {
  return (
    <div
      data-ui="recording-meter"
      className="flex w-2/5 min-w-0 max-w-40 items-center gap-1.5 pl-2 @max-[19rem]:gap-1"
    >
      <span
        aria-hidden="true"
        className="size-2 shrink-0 rounded-full bg-danger @max-[19rem]:hidden"
      />
      <Elapsed startedAt={startedAt} />
      <LevelMeter subscribe={subscribe} />
    </div>
  );
}

function Elapsed({ startedAt }: { startedAt: number }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 500);
    return () => clearInterval(timer);
  }, []);
  const seconds = Math.max(0, Math.floor((now - startedAt) / 1000));
  return (
    <span className="shrink-0 text-xs tabular-nums text-muted-foreground">
      {Math.floor(seconds / 60)}:{String(seconds % 60).padStart(2, "0")}
    </span>
  );
}

const LEVEL_BARS = 24;

/** Writes bar heights directly so audio levels do not rerender the composer. */
function LevelMeter({
  subscribe,
}: {
  subscribe: (listener: (level: number) => void) => () => void;
}) {
  const bars = useRef<(HTMLSpanElement | null)[]>([]);
  useEffect(() => {
    const history: number[] = Array.from({ length: LEVEL_BARS }, () => 0);
    return subscribe((level) => {
      history.pop();
      // Speech RMS is usually under 0.25, so a square root spreads it across the bar height.
      history.unshift(Math.min(1, Math.sqrt(level) * 1.8));
      history.forEach((value, index) => {
        const bar = bars.current[index];
        if (bar) bar.style.transform = `scaleY(${0.2 + value * 0.8})`;
      });
    });
  }, [subscribe]);
  return (
    <span
      aria-hidden="true"
      className="flex h-5 min-w-0 flex-row-reverse items-center gap-0.5 overflow-hidden px-1 @max-[19rem]:order-first @max-[19rem]:px-0"
    >
      {[...Array(LEVEL_BARS).keys()].map((index) => (
        <span
          key={index}
          ref={(element) => {
            bars.current[index] = element;
          }}
          className="h-full w-0.5 shrink-0 origin-center scale-y-20 rounded-full bg-primary transition-transform duration-75 @max-[19rem]:bg-danger"
        />
      ))}
    </span>
  );
}
