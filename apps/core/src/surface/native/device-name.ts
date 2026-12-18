// Order matters: Edge and Opera also claim to be Chrome, and every iOS browser claims to be Safari.
const BROWSERS: readonly (readonly [RegExp, string])[] = [
  [/\bEdg(?:e|A|iOS)?\//, "Edge"],
  [/\bOPR\//, "Opera"],
  [/\b(?:Firefox|FxiOS)\//, "Firefox"],
  [/(?:Chrome|CriOS)\//, "Chrome"],
  [/\bAppleWebKit\/.*\bMobile\/|\bSafari\//, "Safari"],
];
// Android also claims to be Linux, and iOS claims to be like Mac OS X.
const SYSTEMS: readonly (readonly [RegExp, string])[] = [
  [/\biPhone\b/, "iPhone"],
  [/\biPad\b/, "iPad"],
  [/\bAndroid\b/, "Android"],
  [/\bWindows\b/, "Windows"],
  [/\bMac OS X\b/, "macOS"],
  [/\bCrOS\b/, "ChromeOS"],
  [/\bLinux\b/, "Linux"],
];
const MOBILE_SYSTEMS: ReadonlySet<string | undefined> = new Set(["iPhone", "iPad", "Android"]);

function firstMatch(
  entries: readonly (readonly [RegExp, string])[],
  userAgent: string,
): string | undefined {
  return entries.find(([pattern]) => pattern.test(userAgent))?.[1];
}

export function describeDevice(userAgent: string): { name: string; mobile: boolean } {
  const browser = firstMatch(BROWSERS, userAgent);
  const system = firstMatch(SYSTEMS, userAgent);
  const name = browser && system ? `${browser} on ${system}` : (browser ?? system);
  return { name: name ?? "Unknown device", mobile: MOBILE_SYSTEMS.has(system) };
}
