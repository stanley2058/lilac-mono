import type { AdapterPlatform } from "./lilac-spec";

export function isAdapterPlatform(x: unknown): x is AdapterPlatform {
  return (
    x === "discord" ||
    x === "github" ||
    x === "native" ||
    x === "whatsapp" ||
    x === "slack" ||
    x === "telegram" ||
    x === "web" ||
    x === "unknown"
  );
}
