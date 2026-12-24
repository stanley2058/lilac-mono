import { Result } from "better-result";
import { parsePage, type PageToParse } from "./page-parser";

declare const self: Worker;

self.onmessage = (event: MessageEvent<PageToParse>) => {
  const parsed = Result.try({
    try: () => parsePage(event.data),
    catch: () => ({ unavailable: true }),
  });
  self.postMessage(parsed.match({ ok: (content) => content, err: () => undefined }));
};
