import { createDownload } from "ai";
import { opaqueErrorMessage } from "@stanley2058/lilac-utils";
import { Panic, Result, TaggedError } from "better-result";

import { captureError } from "@stanley2058/lilac-utils/error-capture";
import { fetchPublicUrl } from "@stanley2058/lilac-utils/public-resource";
import type { ReadRemoteMedia } from "./fs";

export class RemoteMediaTooLarge extends TaggedError("RemoteMediaTooLarge")<{
  readonly message: string;
}> {}

class RemoteMediaDownloadFailed extends TaggedError("RemoteMediaDownloadFailed")<{
  readonly cause?: unknown;
  readonly message: string;
}> {}

export const readRemoteMedia: ReadRemoteMedia = async ({ url, abortSignal, maxBytes }) => {
  const captured = (
    await Result.tryPromise({
      try: () => createDownload({ maxBytes })({ url, abortSignal }),
      catch: captureError,
    })
  ).match<
    | { readonly kind: "success"; readonly data: Uint8Array }
    | { readonly kind: "failure"; readonly cause: Error }
  >({
    ok: ({ data }) => ({ kind: "success", data }),
    err: ({ cause }) => ({ kind: "failure", cause }),
  });
  if (captured.kind === "success") return Result.ok({ data: captured.data });
  if (Panic.is(captured.cause)) throw captured.cause;
  // The SDK exposes size failures only through its download error message.
  if (/too large|media limit|maximum \d+ bytes|exceeded.*bytes/i.test(captured.cause.message)) {
    return Result.err(new RemoteMediaTooLarge({ message: captured.cause.message }));
  }
  return Result.err(
    new RemoteMediaDownloadFailed({
      cause: captured.cause,
      message: opaqueErrorMessage(captured.cause, "Remote media download failed"),
    }),
  );
};

/** The SDK download checks IP literals but not resolved names, so restricted reads use this one. */
export async function readPublicRemoteMedia(
  { url, abortSignal, maxBytes }: Parameters<ReadRemoteMedia>[0],
  fetchUrl = fetchPublicUrl,
): ReturnType<ReadRemoteMedia> {
  const signal = abortSignal ?? new AbortController().signal;
  const fetched = await fetchUrl(url.href, { accept: "*/*", signal });
  if (fetched.isErr()) {
    return Result.err(
      new RemoteMediaDownloadFailed({
        cause: fetched.error,
        message: "The file is unreachable, or its address is not public",
      }),
    );
  }
  const response = fetched.value;
  const read = await Result.tryPromise({
    try: () => readLimitedBody(response, maxBytes),
    catch: captureError,
  });
  return read
    .mapError(
      ({ cause }): Error =>
        new RemoteMediaDownloadFailed({ cause, message: "Remote media download failed" }),
    )
    .andThen((result) => result);
}

async function readLimitedBody(
  response: Response,
  maxBytes: number,
): Promise<Result<{ data: Uint8Array }, Error>> {
  if (!response.ok) {
    await response.body?.cancel();
    return Result.err(
      new RemoteMediaDownloadFailed({
        message: `Remote media download failed (${response.status})`,
      }),
    );
  }
  const tooLarge = () =>
    Result.err(
      new RemoteMediaTooLarge({ message: `Download exceeded the maximum of ${maxBytes} bytes` }),
    );
  if (Number(response.headers.get("content-length")) > maxBytes) {
    await response.body?.cancel();
    return tooLarge();
  }
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of response.body ?? []) {
    size += chunk.byteLength;
    if (size > maxBytes) return tooLarge();
    chunks.push(chunk);
  }
  return Result.ok({ data: Buffer.concat(chunks) });
}
