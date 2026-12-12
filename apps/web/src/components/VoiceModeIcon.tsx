import type { ReactNode } from "react";
import type { VoiceMode } from "../voice-dictation";

function Glyph({ className, children }: { className?: string; children: ReactNode }) {
  return (
    <svg
      className={className}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      {children}
    </svg>
  );
}

// Every set draws text as a T and audio as level bars. Both together is a T with bars beside its stem.
const outputPaths: Record<VoiceMode, string> = {
  text: "M4 7V4h16v3M12 4v16M9 20h6",
  both: "M4 4h16M12 4v17M8 10v7M16 10v7M4 12v3M20 12v3",
  audio: "M4 10v4M8 7v10M12 3v18M16 7v10M20 10v4",
};
const capsulePaths: Record<VoiceMode, string> = {
  text: "M7 5V2h10v3M12 2v12",
  both: "M7 2h10M12 2v13M8 6.5v4M16 6.5v4",
  audio: "M8 6v5M12 2v13M16 6v5",
};
const badgePaths: Record<VoiceMode, string> = {
  text: "M14 14h9M18.5 14v9",
  both: "M13.5 13h10M18.5 13v10M14.5 17v3M22.5 17v3",
  audio: "M14 17v3M18.5 14v9M23 17v3",
};

/** What a voice mode adds to the draft. */
export function VoiceOutputIcon({ mode }: { mode: VoiceMode }) {
  return (
    <Glyph>
      <path d={outputPaths[mode]} />
    </Glyph>
  );
}

/** A microphone whose capsule is the output of the mode. */
export function VoiceInputIcon({ mode }: { mode: VoiceMode }) {
  return (
    <Glyph>
      <path d="M4 11a8 8 0 0 0 16 0M12 19v3" />
      <path d={capsulePaths[mode]} />
    </Glyph>
  );
}

/** A checkmark with the output of the mode below it. */
export function VoiceFinishIcon({ mode }: { mode: VoiceMode }) {
  return (
    <Glyph className="size-5.5">
      <path d="M14 3 6 12 2 8" />
      <path d={badgePaths[mode]} />
    </Glyph>
  );
}
