import { useId } from "react";
import { cn } from "cn";

const PETAL =
  "M0 -.06C-.10 -.15 -.28 -.30 -.34 -.56C-.39 -.79 -.25 -1 0 -1C.25 -1 .39 -.79 .34 -.56C.28 -.30 .10 -.15 0 -.06Z";

const LIT = "fill-[var(--ui-brand-warm)]";
const MID = "fill-[color-mix(in_oklab,var(--ui-primary)_50%,var(--ui-brand-warm))]";
const SHADE = "fill-[color-mix(in_oklab,var(--ui-primary)_86%,var(--ui-background))]";

/** Petal angles match the front blossom in the app icon; the upper-left petals catch the light. */
const PETALS = [
  { angle: -56, tone: LIT },
  { angle: 16, tone: LIT },
  { angle: 88, tone: SHADE },
  { angle: 160, tone: SHADE },
  { angle: 232, tone: MID },
] as const;

/** The "lilac" logotype, with a five-petal blossom for the dot of the i. */
export function Wordmark({ className }: { className?: string }) {
  const petalMaskId = useId();
  return (
    <span className={cn("brand inline-flex text-2xl", className)}>
      <svg
        viewBox="0 0 198 96"
        role="img"
        aria-label="lilac"
        className="h-[1.24em] w-[2.5575em] flex-none"
      >
        {/* A mask cuts the ring around the buds so it shows whatever surface sits behind the mark. */}
        <mask id={petalMaskId} maskUnits="userSpaceOnUse" x="0" y="0" width="198" height="96">
          <rect width="198" height="96" fill="white" />
          <circle cx="39" cy="16.5" r="3.2" fill="black" />
        </mask>
        <rect className="fill-current" x="4" y="16" width="12" height="69" rx="1.6" />
        <rect className="fill-current" x="33" y="38.5" width="12" height="46.5" rx="1.6" />
        <g mask={`url(#${petalMaskId})`}>
          <g transform="translate(39 16.5) scale(16)">
            {PETALS.map(({ angle, tone }) => (
              <path key={angle} className={tone} transform={`rotate(${angle})`} d={PETAL} />
            ))}
          </g>
        </g>
        <circle className={LIT} cx="39" cy="16.5" r="2" />
        <rect className="fill-current" x="62" y="16" width="12" height="69" rx="1.6" />
        <path
          className="fill-current"
          fillRule="evenodd"
          d="M124.2 35.4H133.4Q135 35.4 135 37V83.4Q135 85 133.4 85H124.8Q123.6 85 123.6 83.6V78.8C119.9 83.4 114.3 86.2 107.4 86.2C93.8 86.2 84.4 75.5 84.4 60.2C84.4 44.9 93.8 34.2 107.4 34.2C114.3 34.2 119.9 37.0 123.6 41.6V37Q123.6 35.4 124.2 35.4ZM109.4 75.6C117.7 75.6 123.4 69.1 123.4 60.2C123.4 51.3 117.7 44.8 109.4 44.8C101.1 44.8 95.8 51.3 95.8 60.2C95.8 69.1 101.1 75.6 109.4 75.6Z"
        />
        <path
          className="fill-current"
          d="M191.5 43.9A25.2 26 0 1 0 191.5 76.5L183.1 69.8A13.8 15.6 0 1 1 183.1 50.6Z"
        />
      </svg>
    </span>
  );
}
