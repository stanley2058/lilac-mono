import { seededRandom } from "../engine/decisions";
import type { Direction } from "./cutting-proxy";

export type Sent = "append" | "script" | "unknown-script" | "transaction" | "range";
export type Step =
  | { readonly kind: "send"; readonly command: Sent; readonly name: string }
  | { readonly kind: "hold"; readonly direction: Direction }
  | { readonly kind: "release" }
  | { readonly kind: "cut" }
  /** The connection stays away until the client gives up on what waits. */
  | { readonly kind: "wait-for-give-up" }
  | { readonly kind: "reopen" }
  | { readonly kind: "disconnect" };

const COMMANDS: readonly Sent[] = [
  "append",
  "append",
  "append",
  "script",
  "unknown-script",
  "transaction",
  "range",
];

/** What a client does, and what happens to its connections meanwhile. */
export function clientScript(seed: number): Step[] {
  const random = seededRandom(seed);
  const steps: Step[] = [];
  let sent = 0;
  const send = (most: number): void => {
    for (let left = Math.floor(random() * (most + 1)); left > 0; left -= 1) {
      sent += 1;
      const command = COMMANDS[Math.floor(random() * COMMANDS.length)]!;
      steps.push({ kind: "send", command, name: `${command}-${sent}` });
    }
  };
  const rounds = 1 + Math.floor(random() * 4);
  let gaveUp = false;
  for (let round = 0; round < rounds; round += 1) {
    send(3);
    const held = random();
    if (held < 0.7) steps.push({ kind: "hold", direction: held < 0.45 ? "replies" : "sends" });
    send(3);
    if (held < 0.7 && random() < 0.3) {
      steps.push({ kind: "release" });
      continue;
    }
    steps.push({ kind: "cut" });
    send(2);
    if (round === rounds - 1 && random() < 0.3) {
      steps.push({ kind: "disconnect" });
      send(1);
      return steps;
    }
    if (!gaveUp && random() < 0.2) {
      gaveUp = true;
      steps.push({ kind: "wait-for-give-up" });
      send(2);
    }
    steps.push({ kind: "reopen" });
  }
  send(2);
  steps.push({ kind: "disconnect" });
  send(1);
  return steps;
}
