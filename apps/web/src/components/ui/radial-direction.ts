/** Clockwise from the top, 45 degrees apart. */
export const radialDirections = [
  "up",
  "up-right",
  "right",
  "down-right",
  "down",
  "down-left",
  "left",
  "up-left",
] as const;

export type RadialDirection = (typeof radialDirections)[number];

/** How far a held pointer travels before it aims at an item instead of the center. */
const DEAD_ZONE = 20;

export function radialDirection(dx: number, dy: number): RadialDirection | undefined {
  if (Math.hypot(dx, dy) < DEAD_ZONE) return undefined;
  const turns = Math.atan2(dx, -dy) / (2 * Math.PI);
  const count = radialDirections.length;
  return radialDirections[(Math.round(turns * count) + count) % count];
}

/** Unit offset from the center, with y pointing down. */
export function radialOffset(direction: RadialDirection): { x: number; y: number } {
  const angle = (radialDirections.indexOf(direction) / radialDirections.length) * 2 * Math.PI;
  return { x: Math.sin(angle), y: -Math.cos(angle) };
}
