import {
  memo,
  useContext,
  useEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactElement,
} from "react";
import { useQuery } from "@tanstack/react-query";
import { useStore } from "zustand";
import { AudioLines, CircleAlert, RotateCcw, X } from "lucide-react";
import type { NativeClient } from "@stanley2058/lilac-client";
import { queryNativeRPC, useNativeOnline, voiceStatusKey } from "../queries";
import {
  isRecordingPhase,
  rememberVoiceMode,
  startingVoiceMode,
  voiceModeAvailable,
  voiceModeLabels,
  voiceModeStore,
  type VoiceMode,
  type Dictation,
  type DictationPhase,
} from "../voice-dictation";
import { IconButton } from "./ui";
import { Button } from "./ui/button";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuRadioGroup,
  ContextMenuRadioItem,
  ContextMenuTrigger,
} from "./ui/context-menu";
import { SurfaceVisibilityContext } from "./ui/surface-visibility";
import { LoadingSpinner } from "./ui/loading-spinner";
import { WorkingText } from "./ui/working-text";
import { VoiceFinishIcon, VoiceInputIcon, VoiceOutputIcon } from "./VoiceModeIcon";

type ComposerDictationProps = {
  client?: NativeClient;
  dictation: Dictation;
  disabled: boolean;
  attachmentDisabled?: boolean;
};

/** The voice input button. While dictating, cancel takes its place and finish takes the send button's. */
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
  const preference = useStore(voiceModeStore, (store) => store.mode);
  const [returning, setReturning] = useState(false);
  if (state.phase !== "idle" && !returning) setReturning(true);
  if (state.phase === "idle") {
    const available = !!state.status?.transcription || (!!client && !attachmentDisabled);
    const canAttach = !disabled && !attachmentDisabled;
    const mode = startingVoiceMode(preference, state.status?.transcription, canAttach);
    return (
      <VoiceInputButton
        mode={mode}
        transcription={state.status?.transcription !== false}
        canAttach={canAttach}
        available={available}
        disabled={disabled}
        returning={returning}
        onMode={rememberVoiceMode}
        onStart={() => void dictation.start(preference)}
      />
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

export function VoiceInputButton(props: {
  mode: VoiceMode;
  transcription: boolean;
  canAttach: boolean;
  available: boolean;
  disabled?: boolean;
  /** Dictation just ended. Unset on first render, so the mic does not animate in then. */
  returning?: boolean;
  onMode: (mode: VoiceMode) => void;
  onStart: () => void;
}) {
  const disabled = props.disabled || !props.available;
  const label = `Voice input: ${voiceModeLabels[props.mode].toLowerCase()}`;
  return (
    <VoiceModeMenu
      mode={props.mode}
      transcription={props.transcription}
      canAttach={props.canAttach}
      disabled={disabled}
      onMode={props.onMode}
    >
      <IconButton
        label={label}
        tooltip={
          props.available ? <VoiceModeTooltip label={label} /> : "Voice input is unavailable here"
        }
        className="rounded-full"
        data-dictation-return={props.returning || undefined}
        disabled={disabled}
        // Keeps the editor selection, which marks where the transcript goes.
        onMouseDown={(event) => event.preventDefault()}
        onClick={props.onStart}
      >
        <VoiceInputIcon mode={props.mode} />
      </IconButton>
    </VoiceModeMenu>
  );
}

function VoiceModeTooltip({ label }: { label: string }) {
  return (
    <span className="grid">
      {label}
      <span className="opacity-70">Right-click to change</span>
    </span>
  );
}

/** macOS has no key that opens context menus, so Shift+F10 is handled here for every platform. */
function openMenuFromKeyboard(event: KeyboardEvent<HTMLElement>) {
  if (!event.shiftKey || event.key !== "F10") return;
  event.preventDefault();
  const { x, y, width } = event.currentTarget.getBoundingClientRect();
  event.currentTarget.dispatchEvent(
    new MouseEvent("contextmenu", {
      bubbles: true,
      cancelable: true,
      clientX: x + width / 2,
      clientY: y,
      button: 2,
    }),
  );
}

const modes = ["text", "both", "audio"] as const;

/** Right-click or long-press menu that picks what a recording adds to the draft. */
function VoiceModeMenu(props: {
  mode: VoiceMode;
  transcription: boolean;
  canAttach: boolean;
  disabled?: boolean;
  onMode: (mode: VoiceMode) => void;
  children: ReactElement;
}) {
  const [open, setOpen] = useState(false);
  const visible = useContext(SurfaceVisibilityContext);
  // A disabled menu ignores Escape and outside presses, so it must not stay open.
  if (open && (props.disabled || !visible)) setOpen(false);
  // Hiding an Activity keeps state but runs effect cleanups.
  useEffect(() => () => setOpen(false), []);
  return (
    <ContextMenu open={open} onOpenChange={setOpen} disabled={props.disabled}>
      <ContextMenuTrigger
        render={props.children}
        aria-keyshortcuts="Shift+F10"
        onKeyDown={openMenuFromKeyboard}
        onTouchEnd={(event) => {
          // Releasing the long press must not also click the button.
          if (open) event.preventDefault();
        }}
      />
      <ContextMenuContent side="top" align="end" aria-label="Voice input mode" className="min-w-44">
        <ContextMenuRadioGroup value={props.mode} onValueChange={props.onMode}>
          {modes.map((mode) => (
            <ContextMenuRadioItem
              key={mode}
              value={mode}
              closeOnClick
              disabled={!voiceModeAvailable(mode, props.transcription, props.canAttach)}
            >
              <VoiceOutputIcon mode={mode} />
              {voiceModeLabels[mode]}
            </ContextMenuRadioItem>
          ))}
        </ContextMenuRadioGroup>
      </ContextMenuContent>
    </ContextMenu>
  );
}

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
  const expanded = !isRecordingPhase(phase);
  return (
    <>
      <div
        role="group"
        aria-label="Voice input"
        data-ui="composer-dictation-pill"
        data-phase={phase.phase}
        data-expanded={expanded || undefined}
        className={
          expanded
            ? "flex h-9 min-w-0 max-w-full items-center gap-1 rounded-full bg-surface-hover pl-3 text-sm"
            : "flex items-center"
        }
        onMouseDown={(event) => event.preventDefault()}
      >
        <DictationStatus {...props} />
        {/* Last, so cancel stays where the mic was in every phase. */}
        <IconButton
          label={phase.phase === "error" ? "Discard recording" : "Cancel voice input"}
          className="size-9 rounded-full"
          onClick={props.onCancel}
        >
          <X className="size-5" />
        </IconButton>
      </div>
      <DictationFinish {...props} />
    </>
  );
});

/** Takes the send button's place until the recording ends. */
function DictationFinish(props: DictationPillProps) {
  const { phase } = props;
  if (!isRecordingPhase(phase)) return null;
  const starting = phase.phase === "starting";
  const label = starting ? "Starting microphone…" : finishLabels[phase.mode];
  return (
    <VoiceModeMenu
      mode={phase.mode}
      transcription={props.transcription}
      canAttach={!props.attachmentDisabled}
      disabled={starting}
      onMode={props.onMode}
    >
      <IconButton
        label={label}
        tooltip={starting ? label : <VoiceModeTooltip label={label} />}
        variant="default"
        className="rounded-full"
        // The microphone usually starts within a frame or two, so a disabled look would flash.
        aria-disabled={starting}
        data-starting={starting || undefined}
        // Keeps the editor focused while recording.
        onMouseDown={(event) => event.preventDefault()}
        onClick={props.onStop}
      >
        <VoiceFinishIcon mode={phase.mode} />
      </IconButton>
    </VoiceModeMenu>
  );
}

function DictationStatus(props: DictationPillProps) {
  const { phase } = props;
  switch (phase.phase) {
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
          <WorkingText className="truncate">Transcribing…</WorkingText>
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
          ) : null}
        </>
      );
    case "starting":
    case "recording":
    case "idle":
      return null;
  }
}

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
