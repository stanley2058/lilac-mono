import { Result } from "better-result";
import { parseLinkPreview } from "./link-preview-parser";

declare const self: Worker;

self.onmessage = async (event: MessageEvent<{ html: string; href: string }>) => {
  const parsed = await Result.tryPromise({
    try: () => parseLinkPreview(event.data.html, event.data.href),
    catch: () => ({ unavailable: true }),
  });
  self.postMessage(parsed.match({ ok: (preview) => preview, err: () => ({}) }));
};
