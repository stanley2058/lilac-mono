import type { NativeClient } from "@stanley2058/lilac-client";
import { Result } from "better-result";
import { establishWebSession } from "./http";

const RENEWAL_INTERVAL_MS = 60 * 60_000;

export function createSessionRenewal(
  renew: () => Promise<boolean> = () => establishWebSession(),
  now: () => number = Date.now,
): () => Promise<void> {
  let renewedAt = Number.NEGATIVE_INFINITY;
  let renewing = false;
  return async () => {
    if (renewing || now() - renewedAt < RENEWAL_INTERVAL_MS) return;
    renewing = true;
    // A failed renewal changes nothing yet: the next one retries, and the connection reports an
    // ended session.
    const renewed = (await Result.tryPromise({ try: renew, catch: () => undefined })).match({
      ok: (value) => value,
      err: () => false,
    });
    renewing = false;
    if (renewed) renewedAt = now();
  };
}

/** Extends the Lilac session while the app is in use, so only an unused device signs out. */
export function watchSessionRenewal(
  client: Pick<NativeClient, "subscribe">,
  renew: () => Promise<void> = createSessionRenewal(),
  events: Pick<EventTarget, "addEventListener" | "removeEventListener"> = window,
): () => void {
  const request = () => {
    void renew();
  };
  const stop = client.subscribe((event) => {
    if (event.kind === "connection" && event.state === "online") request();
  });
  events.addEventListener("focus", request);
  request();
  return () => {
    stop();
    events.removeEventListener("focus", request);
  };
}
