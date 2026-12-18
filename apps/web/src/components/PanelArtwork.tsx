import { memo, useId } from "react";
import "./panel-artwork.css";

const WORDMARK_PETAL =
  "M0 -.06C-.10 -.15 -.28 -.30 -.34 -.56C-.39 -.79 -.25 -1 0 -1C.25 -1 .39 -.79 .34 -.56C.28 -.30 .10 -.15 0 -.06Z";

const BOTANICAL_PETAL =
  "M0 -2.5C-2.4 -4.4 -6.7 -8.7 -7.1 -12.9C-7.5 -17 -4.4 -20 0 -20C4.6 -20 7.8 -16.2 6.7 -11.8C5.6 -7.7 2.2 -4.2 0 -2.5Z";

const FLORET_LIT_ANGLES = [-56, 16] as const;
const FLORET_SHADE_ANGLES = [88, 160, 232] as const;
const FLORET_ANGLES = [...FLORET_LIT_ANGLES, ...FLORET_SHADE_ANGLES] as const;

const SIDEBAR_DOTS = [
  [270, 246],
  [219, 298],
  [181, 309],
  [125, 356],
  [47, 383],
  [26, 469],
  [63, 536],
  [161, 563],
  [217, 615],
  [278, 686],
] as const;

/**
 * Drifting lilac petals and whisper silk contours behind the left sidebar.
 * Composed to sit quietly behind both sparse and full thread lists, and vanishes when
 * `--ui-accent-wash` is 0%.
 */
export const SidebarAmbientArt = memo(function SidebarAmbientArt() {
  const id = useId();
  const washGradId = `${id}-wash-grad`;
  const fadeGradId = `${id}-fade-grad`;
  const fadeMaskId = `${id}-fade-mask`;
  const silkGradId = `${id}-silk-grad`;
  const petalId = `${id}-petal`;
  const echoId = `${id}-echo`;
  return (
    <div className="sidebar-ambient" aria-hidden="true">
      <svg
        xmlns="http://www.w3.org/2000/svg"
        viewBox="0 0 304 820"
        preserveAspectRatio="xMidYMid slice"
        aria-hidden="true"
        fill="none"
        color="var(--ui-primary)"
        strokeLinecap="round"
        strokeLinejoin="round"
      >
        <defs>
          <linearGradient id={washGradId} x1="15%" y1="5%" x2="74%" y2="94%">
            <stop stopColor="var(--ui-brand-warm)" stopOpacity=".2" />
            <stop offset=".54" stopColor="var(--ui-primary)" stopOpacity=".1" />
            <stop offset="1" stopColor="var(--ui-primary)" stopOpacity=".03" />
          </linearGradient>
          <linearGradient
            id={fadeGradId}
            gradientUnits="userSpaceOnUse"
            x1="0"
            y1="0"
            x2="0"
            y2="820"
          >
            <stop offset="0" stopColor="currentColor" stopOpacity="0" />
            <stop offset=".16" stopColor="currentColor" stopOpacity="0" />
            <stop offset=".2134" stopColor="currentColor" stopOpacity=".12" />
            <stop offset=".3" stopColor="currentColor" />
            <stop offset=".88" stopColor="currentColor" />
            <stop offset=".9207" stopColor="currentColor" stopOpacity=".76" />
            <stop offset=".98" stopColor="currentColor" stopOpacity="0" />
          </linearGradient>
          <mask
            id={fadeMaskId}
            maskUnits="userSpaceOnUse"
            x="0"
            y="0"
            width="304"
            height="820"
            style={{ maskType: "alpha" }}
          >
            <rect width="304" height="820" fill={`url(#${fadeGradId})`} />
          </mask>
          <linearGradient
            id={silkGradId}
            gradientUnits="userSpaceOnUse"
            x1="0"
            y1="173"
            x2="0"
            y2="761"
          >
            <stop stopColor="currentColor" stopOpacity="0" />
            <stop offset=".2" stopColor="currentColor" />
            <stop offset=".36" stopColor="currentColor" stopOpacity=".58" />
            <stop offset=".5" stopColor="var(--ui-brand-warm)" stopOpacity=".88" />
            <stop offset=".68" stopColor="currentColor" stopOpacity=".55" />
            <stop offset=".83" stopColor="currentColor" />
            <stop offset="1" stopColor="currentColor" stopOpacity="0" />
          </linearGradient>
          <path id={petalId} vectorEffect="non-scaling-stroke" d={WORDMARK_PETAL} />
          <g id={echoId}>
            <use href={`#${petalId}`} vectorEffect="non-scaling-stroke" />
            <use
              href={`#${petalId}`}
              transform="translate(0 -.09) scale(.69)"
              strokeWidth=".65"
              opacity=".54"
              vectorEffect="non-scaling-stroke"
            />
          </g>
        </defs>

        <g mask={`url(#${fadeMaskId})`}>
          <g stroke={`url(#${silkGradId})`} strokeWidth=".75">
            <path
              opacity=".1"
              vectorEffect="non-scaling-stroke"
              d="M303 169C262 302 -16 315 -8 451S220 575 265 751"
            />
            <path
              opacity=".15"
              vectorEffect="non-scaling-stroke"
              d="M325 172C274 309 7 325 13 451S248 570 302 762"
            />
            <path
              opacity=".095"
              vectorEffect="non-scaling-stroke"
              d="M351 178C288 321 34 338 37 452S274 565 345 768"
            />
          </g>
          <g fill={`url(#${washGradId})`} stroke="currentColor" strokeWidth=".75">
            <use
              href={`#${petalId}`}
              transform="translate(246 285) rotate(-31) scale(16)"
              strokeOpacity=".16"
              vectorEffect="non-scaling-stroke"
            />
            <use
              href={`#${petalId}`}
              transform="translate(205 415) rotate(49) scale(22)"
              strokeOpacity=".19"
              vectorEffect="non-scaling-stroke"
            />
            <use
              href={`#${petalId}`}
              transform="translate(52 579) rotate(-128) scale(17)"
              strokeOpacity=".15"
              vectorEffect="non-scaling-stroke"
            />
            <use
              href={`#${petalId}`}
              transform="translate(237 643) rotate(113) scale(21)"
              strokeOpacity=".18"
              vectorEffect="non-scaling-stroke"
            />
          </g>
          <g stroke="currentColor" strokeWidth=".85">
            <use
              href={`#${petalId}`}
              transform="translate(153 259) rotate(64) scale(11)"
              opacity=".11"
              vectorEffect="non-scaling-stroke"
            />
            <use
              href={`#${echoId}`}
              transform="translate(86 393) rotate(-69) scale(15)"
              opacity=".12"
              vectorEffect="non-scaling-stroke"
            />
            <use
              href={`#${petalId}`}
              transform="translate(269 509) rotate(153) scale(12)"
              opacity=".14"
              vectorEffect="non-scaling-stroke"
            />
            <use
              href={`#${echoId}`}
              transform="translate(153 700) rotate(27) scale(18)"
              opacity=".145"
              vectorEffect="non-scaling-stroke"
            />
          </g>
          <g fill="currentColor" opacity=".11">
            {SIDEBAR_DOTS.map(([cx, cy]) => (
              <circle key={`${cx}-${cy}`} cx={cx} cy={cy} r=".8" />
            ))}
          </g>
        </g>
      </svg>
    </div>
  );
});

/**
 * Sleek monoline botanical lilac branch anchored to the bottom-right of the main chat panel.
 * Softens automatically at narrower/mobile widths and vanishes when `--ui-accent-wash` is 0%.
 */
export const ChatBotanicalArt = memo(function ChatBotanicalArt() {
  const id = useId();
  const washGradId = `${id}-wash-grad`;
  const fadeGradId = `${id}-fade-grad`;
  const fadeMaskId = `${id}-fade-mask`;
  const petalId = `${id}-petal`;
  const foldedId = `${id}-folded`;
  const heartId = `${id}-heart`;
  return (
    <div className="main-panel-art" aria-hidden="true">
      <svg
        xmlns="http://www.w3.org/2000/svg"
        viewBox="0 0 288 460"
        preserveAspectRatio="xMaxYMax meet"
        aria-hidden="true"
        color="var(--ui-primary)"
        fill="none"
        strokeLinecap="round"
        strokeLinejoin="round"
      >
        <defs>
          <linearGradient id={washGradId} x1="15%" y1="5%" x2="74%" y2="94%">
            <stop stopColor="var(--ui-brand-warm)" stopOpacity=".2" />
            <stop offset=".54" stopColor="var(--ui-primary)" stopOpacity=".1" />
            <stop offset="1" stopColor="var(--ui-primary)" stopOpacity=".03" />
          </linearGradient>
          <linearGradient id={fadeGradId} x1="0" y1="0" x2="0" y2="1">
            <stop offset=".84" stopColor="currentColor" />
            <stop offset=".89" stopColor="currentColor" stopOpacity=".82" />
            <stop offset=".95" stopColor="currentColor" stopOpacity=".22" />
            <stop offset="1" stopColor="currentColor" stopOpacity="0" />
          </linearGradient>
          <mask
            id={fadeMaskId}
            maskUnits="userSpaceOnUse"
            x="0"
            y="0"
            width="288"
            height="460"
            style={{ maskType: "alpha" }}
          >
            <rect width="288" height="460" fill={`url(#${fadeGradId})`} />
          </mask>
          <path id={petalId} vectorEffect="non-scaling-stroke" d={BOTANICAL_PETAL} />
          <g id={foldedId}>
            <use href={`#${petalId}`} vectorEffect="non-scaling-stroke" />
            <path
              d="M-.25 -5.6Q-1.7 -8.6 -.85 -12.25"
              fill="none"
              strokeWidth=".65"
              opacity=".46"
              vectorEffect="non-scaling-stroke"
            />
          </g>
          <g id={heartId}>
            <circle
              r="1"
              stroke="var(--ui-brand-warm)"
              strokeWidth=".85"
              vectorEffect="non-scaling-stroke"
            />
            <circle r=".33" stroke="none" fill="var(--ui-brand-warm)" />
          </g>
        </defs>

        <g mask={`url(#${fadeMaskId})`} stroke="currentColor">
          {/* Continuous tapered stem narrowing from 1.15px at the base to 0.75px at the tip. */}
          <path
            fill="currentColor"
            stroke="none"
            d="M266.446 461.153C253.47 414.15 193.49 394.1 182.501 333.09C175.51 294.09 197.55 265.13 183.573 217.125C173.08 181.12 164.76 146.33 132.781 123.305L133.219 122.695C165.24 145.67 173.92 180.88 184.427 216.875C198.45 264.87 176.49 293.91 183.499 332.91C194.51 393.9 254.53 413.85 267.554 460.847Z"
          />
          <g strokeWidth=".85">
            <path
              d="M181.7 321.6C173 307 161 308 149 320M182.8 299.8C193 291 202 287 216 290"
              vectorEffect="non-scaling-stroke"
            />
            <path
              fill={`url(#${washGradId})`}
              fillOpacity=".2"
              stroke="none"
              d="M149 320C151 298 132 288 114 295C82 307 91 349 55 375C105 356 116 330 149 320Z"
            />
            <path
              d="M149 320C151 298 132 288 114 295C82 307 91 349 55 375C84 361 124 381 152 355C172 336 168 307 149 320Z"
              vectorEffect="non-scaling-stroke"
            />
            <path
              d="M216 290C201 285 201 269 214 262C229 253 249 262 271 244C259 262 264 288 244 301C228 312 213 303 216 290Z"
              vectorEffect="non-scaling-stroke"
            />
            <path
              d="M149 320C116 330 105 356 55 375M216 290C230 281 250 273 271 244"
              strokeWidth=".65"
              opacity=".75"
              vectorEffect="non-scaling-stroke"
            />
            <g strokeWidth=".55" opacity=".52">
              <path
                d="M135.3 325.5C125 322 125 308 115 299M123.59 332.7C133 337 142 350 150 352M108.38 344.12C98 341 98 330 99 322M91.12 356.63Q103 365 124 364"
                vectorEffect="non-scaling-stroke"
              />
              <path
                d="M225 284.6Q218 275 221 264M235 278.5C242 279 247 287 254 285M246.6 270.13Q244 266 248 259"
                vectorEffect="non-scaling-stroke"
              />
            </g>
          </g>

          <g strokeWidth=".75">
            <path
              d="M143.9 132.1Q136 129 125 133M149.6 138.2Q148.6 131 153 124M156.1 146.6Q158 138 167 133"
              vectorEffect="non-scaling-stroke"
            />
            <path
              d="M174.4 185.2C166 174 156 170 144.17 166.25M174.4 185.2Q175 180 177.36 175.65M184 217Q190 208 201.98 206.93M187.68 267.34Q191 260 199 256.05"
              vectorEffect="non-scaling-stroke"
            />
            <path
              d="M188.63 255.85C174 239 148 242 121.74 214.73M159.55 239.2Q158 235 157.47 227.15"
              strokeWidth=".85"
              vectorEffect="non-scaling-stroke"
            />
          </g>
          <g strokeWidth=".85" fill={`url(#${washGradId})`}>
            <path
              d="M133 123C125 123 122 114 122 106C129 110 137 116 133 123Z"
              vectorEffect="non-scaling-stroke"
            />
            <path
              d="M125 133C121 127 113 129 106 134C113 137 121 139 125 133Z"
              vectorEffect="non-scaling-stroke"
            />
            <path
              d="M153 124C146 119 152 110 158 105C160 114 159 122 153 124Z"
              vectorEffect="non-scaling-stroke"
            />
            <path
              d="M167 133C167 126 175 123 183 123C179 131 174 136 167 133Z"
              vectorEffect="non-scaling-stroke"
            />
          </g>

          <g transform="translate(128 161)" strokeWidth=".85">
            <use
              href={`#${foldedId}`}
              transform="rotate(-36) translate(0 0.143) scale(0.78 0.8571)"
              fill={`url(#${washGradId})`}
              vectorEffect="non-scaling-stroke"
            />
            <use
              href={`#${foldedId}`}
              transform="rotate(37) translate(0 -0.286) scale(0.78 0.6857)"
              fill={`url(#${washGradId})`}
              vectorEffect="non-scaling-stroke"
            />
            <use
              href={`#${petalId}`}
              transform="rotate(108) translate(0 0.143) scale(0.82 0.8571)"
              vectorEffect="non-scaling-stroke"
            />
            <use
              href={`#${petalId}`}
              transform="rotate(183) translate(0 -0.286) scale(0.77 0.6857)"
              vectorEffect="non-scaling-stroke"
            />
            <use
              href={`#${foldedId}`}
              transform="rotate(252) translate(0 0) scale(0.76 0.8)"
              vectorEffect="non-scaling-stroke"
            />
            <use href={`#${heartId}`} transform="scale(2)" vectorEffect="non-scaling-stroke" />
          </g>
          <g transform="translate(184 160)" strokeWidth=".85">
            <use
              href={`#${foldedId}`}
              transform="rotate(-13) translate(0 0.143) scale(0.78 0.8571)"
              fill={`url(#${washGradId})`}
              vectorEffect="non-scaling-stroke"
            />
            <use
              href={`#${petalId}`}
              transform="rotate(61) translate(0 0) scale(0.85 0.8)"
              vectorEffect="non-scaling-stroke"
            />
            <use
              href={`#${petalId}`}
              transform="rotate(130) translate(0 0) scale(0.78 0.8)"
              vectorEffect="non-scaling-stroke"
            />
            <use
              href={`#${petalId}`}
              transform="rotate(203) translate(0 0.143) scale(0.82 0.8571)"
              vectorEffect="non-scaling-stroke"
            />
            <use
              href={`#${foldedId}`}
              transform="rotate(275) translate(0 -0.286) scale(0.75 0.6857)"
              fill={`url(#${washGradId})`}
              vectorEffect="non-scaling-stroke"
            />
            <use href={`#${heartId}`} transform="scale(2)" vectorEffect="non-scaling-stroke" />
          </g>
          <g transform="translate(106 206)" strokeWidth=".85">
            <use
              href={`#${foldedId}`}
              transform="rotate(-25) translate(0 -0.257) scale(0.8 0.7371)"
              fill={`url(#${washGradId})`}
              vectorEffect="non-scaling-stroke"
            />
            <use
              href={`#${foldedId}`}
              transform="rotate(46) translate(0 0.314) scale(0.85 0.9657)"
              fill={`url(#${washGradId})`}
              vectorEffect="non-scaling-stroke"
            />
            <use
              href={`#${petalId}`}
              transform="rotate(119) translate(0 0.171) scale(0.77 0.9086)"
              vectorEffect="non-scaling-stroke"
            />
            <use
              href={`#${petalId}`}
              transform="rotate(190) translate(0 -0.543) scale(0.72 0.6229)"
              vectorEffect="non-scaling-stroke"
            />
            <use
              href={`#${foldedId}`}
              transform="rotate(263) translate(0 0.171) scale(0.72 0.9086)"
              vectorEffect="non-scaling-stroke"
            />
            <use href={`#${heartId}`} transform="scale(2.1)" vectorEffect="non-scaling-stroke" />
          </g>
          <g transform="translate(151 203)" strokeWidth=".95">
            <use
              href={`#${foldedId}`}
              transform="rotate(-51) translate(0 -0.028) scale(1.14 1.1486)"
              fill={`url(#${washGradId})`}
              vectorEffect="non-scaling-stroke"
            />
            <use
              href={`#${foldedId}`}
              transform="rotate(21) translate(0 0.257) scale(1.16 1.2629)"
              fill={`url(#${washGradId})`}
              vectorEffect="non-scaling-stroke"
            />
            <use
              href={`#${foldedId}`}
              transform="rotate(93) translate(0 -0.028) scale(1.22 1.1486)"
              vectorEffect="non-scaling-stroke"
            />
            <use
              href={`#${foldedId}`}
              transform="rotate(165) translate(0 0.257) scale(1.16 1.2629)"
              vectorEffect="non-scaling-stroke"
            />
            <use
              href={`#${foldedId}`}
              transform="rotate(235) translate(0 0.114) scale(1.13 1.2057)"
              vectorEffect="non-scaling-stroke"
            />
            <use href={`#${heartId}`} transform="scale(2.9)" vectorEffect="non-scaling-stroke" />
          </g>
          <g transform="translate(215 196)" strokeWidth=".85">
            <use
              href={`#${foldedId}`}
              transform="rotate(-58) translate(0 0.314) scale(0.91 0.9657)"
              fill={`url(#${washGradId})`}
              vectorEffect="non-scaling-stroke"
            />
            <use
              href={`#${foldedId}`}
              transform="rotate(14) translate(0 -0.114) scale(0.85 0.7943)"
              fill={`url(#${washGradId})`}
              vectorEffect="non-scaling-stroke"
            />
            <use
              href={`#${petalId}`}
              transform="rotate(87) translate(0 0.171) scale(0.76 0.9086)"
              vectorEffect="non-scaling-stroke"
            />
            <use
              href={`#${petalId}`}
              transform="rotate(158) translate(0 -0.257) scale(0.84 0.7371)"
              vectorEffect="non-scaling-stroke"
            />
            <use
              href={`#${foldedId}`}
              transform="rotate(230) translate(0 0.029) scale(0.87 0.8514)"
              vectorEffect="non-scaling-stroke"
            />
            <use href={`#${heartId}`} transform="scale(2.1)" vectorEffect="non-scaling-stroke" />
          </g>
          <g transform="translate(210 237)" strokeWidth=".9">
            <use
              href={`#${foldedId}`}
              transform="rotate(-78) translate(0 -0.343) scale(0.98 0.8829)"
              fill={`url(#${washGradId})`}
              vectorEffect="non-scaling-stroke"
            />
            <use
              href={`#${petalId}`}
              transform="rotate(-6) translate(0 0.228) scale(1.02 1.1114)"
              fill={`url(#${washGradId})`}
              vectorEffect="non-scaling-stroke"
            />
            <use
              href={`#${foldedId}`}
              transform="rotate(66) translate(0 0.086) scale(1.03 1.0543)"
              vectorEffect="non-scaling-stroke"
            />
            <use
              href={`#${petalId}`}
              transform="rotate(139) translate(0 -0.2) scale(1 0.94)"
              vectorEffect="non-scaling-stroke"
            />
            <use
              href={`#${foldedId}`}
              transform="rotate(210) translate(0 0.228) scale(0.97 1.1114)"
              vectorEffect="non-scaling-stroke"
            />
            <use href={`#${heartId}`} transform="scale(2.55)" vectorEffect="non-scaling-stroke" />
          </g>
        </g>
      </svg>
    </div>
  );
});

/**
 * Oversized geometric floret study anchored to the bottom-right of the right side panel.
 * Scales with `--ui-accent-wash` so flat/hairline styles stay blank.
 */
export const RightPanelWatermark = memo(function RightPanelWatermark() {
  const id = useId();
  const washGradId = `${id}-wash-grad`;
  const coolGradId = `${id}-cool-grad`;
  const fadeGradId = `${id}-fade-grad`;
  const fadeMaskId = `${id}-fade-mask`;
  const pointsId = `${id}-points`;
  const densityId = `${id}-density`;
  const fieldMaskId = `${id}-field-mask`;
  const petalId = `${id}-petal`;
  const litId = `${id}-lit`;
  const shadeId = `${id}-shade`;
  const apertureId = `${id}-aperture`;
  const rayId = `${id}-ray`;
  return (
    <div className="right-panel-art" aria-hidden="true">
      <svg
        xmlns="http://www.w3.org/2000/svg"
        viewBox="0 0 288 460"
        preserveAspectRatio="xMaxYMax slice"
        aria-hidden="true"
        fill="none"
        color="var(--ui-primary)"
        strokeLinecap="round"
        strokeLinejoin="round"
      >
        <defs>
          <linearGradient id={washGradId} x1="15%" y1="5%" x2="74%" y2="94%">
            <stop stopColor="var(--ui-brand-warm)" stopOpacity=".2" />
            <stop offset=".54" stopColor="var(--ui-primary)" stopOpacity=".1" />
            <stop offset="1" stopColor="var(--ui-primary)" stopOpacity=".03" />
          </linearGradient>
          <linearGradient id={coolGradId} x1="15%" y1="5%" x2="74%" y2="94%">
            <stop stopColor="currentColor" stopOpacity=".075" />
            <stop offset="1" stopColor="currentColor" stopOpacity=".02" />
          </linearGradient>
          <linearGradient id={fadeGradId} x1="0" y1="0" x2="0" y2="1">
            <stop offset=".18" stopColor="currentColor" stopOpacity="0" />
            <stop offset=".45" stopColor="currentColor" />
            <stop offset=".86" stopColor="currentColor" />
            <stop offset=".92" stopColor="currentColor" stopOpacity=".8" />
            <stop offset=".97" stopColor="currentColor" stopOpacity=".24" />
            <stop offset="1" stopColor="currentColor" stopOpacity="0" />
          </linearGradient>
          <mask
            id={fadeMaskId}
            maskUnits="userSpaceOnUse"
            x="0"
            y="0"
            width="288"
            height="460"
            style={{ maskType: "alpha" }}
          >
            <rect width="288" height="460" fill={`url(#${fadeGradId})`} />
          </mask>
          <pattern id={pointsId} patternUnits="userSpaceOnUse" width="16" height="16" x="6" y="8">
            <circle cx="8" cy="8" r=".8" fill="currentColor" />
          </pattern>
          <radialGradient id={densityId} gradientUnits="userSpaceOnUse" cx="238" cy="352" r="277">
            <stop offset=".36" stopColor="currentColor" stopOpacity="0" />
            <stop offset=".58" stopColor="currentColor" stopOpacity=".16" />
            <stop offset=".69" stopColor="currentColor" stopOpacity=".43" />
            <stop offset=".81" stopColor="currentColor" stopOpacity=".27" />
            <stop offset="1" stopColor="currentColor" stopOpacity="0" />
          </radialGradient>
          <mask
            id={fieldMaskId}
            maskUnits="userSpaceOnUse"
            x="0"
            y="0"
            width="288"
            height="460"
            style={{ maskType: "alpha" }}
          >
            <rect width="288" height="460" fill={`url(#${densityId})`} />
          </mask>
          <path id={petalId} vectorEffect="non-scaling-stroke" d={WORDMARK_PETAL} />
          <g id={litId}>
            {FLORET_LIT_ANGLES.map((angle) => (
              <use
                key={angle}
                href={`#${petalId}`}
                transform={`rotate(${angle})`}
                vectorEffect="non-scaling-stroke"
              />
            ))}
          </g>
          <g id={shadeId}>
            {FLORET_SHADE_ANGLES.map((angle) => (
              <use
                key={angle}
                href={`#${petalId}`}
                transform={`rotate(${angle})`}
                vectorEffect="non-scaling-stroke"
              />
            ))}
          </g>
          <mask
            id={apertureId}
            maskUnits="userSpaceOnUse"
            x="-170"
            y="-170"
            width="340"
            height="340"
            style={{ maskType: "luminance" }}
          >
            <rect x="-170" y="-170" width="340" height="340" fill="white" />
            <circle r="33.6" fill="black" />
          </mask>
          <g id={rayId}>
            <path
              d="M0 -33.6V-179"
              strokeWidth=".65"
              opacity=".22"
              vectorEffect="non-scaling-stroke"
            />
            <circle cy="-179" r="1.25" stroke="none" fill="currentColor" opacity=".65" />
          </g>
        </defs>

        <g mask={`url(#${fadeMaskId})`}>
          <rect width="288" height="460" fill={`url(#${pointsId})`} mask={`url(#${fieldMaskId})`} />
          <g transform="translate(238 352)" stroke="currentColor">
            <circle r="168" strokeWidth=".7" opacity=".35" vectorEffect="non-scaling-stroke" />
            <circle
              r="131"
              strokeWidth=".65"
              strokeDasharray="1.5 5.5"
              opacity=".25"
              vectorEffect="non-scaling-stroke"
            />
            {FLORET_ANGLES.map((angle) => (
              <use key={angle} href={`#${rayId}`} transform={`rotate(${angle})`} />
            ))}
            <g mask={`url(#${apertureId})`}>
              <g strokeWidth=".95" strokeOpacity=".88">
                <use
                  href={`#${litId}`}
                  transform="scale(168)"
                  fill={`url(#${washGradId})`}
                  vectorEffect="non-scaling-stroke"
                />
                <use
                  href={`#${shadeId}`}
                  transform="scale(168)"
                  fill={`url(#${coolGradId})`}
                  vectorEffect="non-scaling-stroke"
                />
              </g>
              <g strokeWidth=".7" opacity=".48">
                <use href={`#${litId}`} transform="scale(131)" vectorEffect="non-scaling-stroke" />
                <use
                  href={`#${shadeId}`}
                  transform="scale(131)"
                  vectorEffect="non-scaling-stroke"
                />
              </g>
            </g>
            <circle r="33.6" strokeWidth=".85" opacity=".64" vectorEffect="non-scaling-stroke" />
            <circle
              r="21"
              stroke="var(--ui-brand-warm)"
              strokeWidth=".95"
              fill={`url(#${washGradId})`}
              opacity=".84"
              vectorEffect="non-scaling-stroke"
            />
            <circle r="2" stroke="none" fill="var(--ui-brand-warm)" opacity=".8" />
          </g>
        </g>
      </svg>
    </div>
  );
});
