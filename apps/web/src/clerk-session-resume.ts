import { Result } from "better-result";
import type { WebRequestFailed } from "./http";

export async function resumeClerkSession(options: {
  getToken: () => Promise<string | null>;
  establish: (token: string) => Promise<Result<unknown, WebRequestFailed>>;
  signal: AbortSignal;
  onSignedIn: () => Promise<void>;
  onError: (message: string) => void;
}): Promise<void> {
  const resumed = await Result.gen(async function* () {
    const token = yield* Result.await(
      Result.tryPromise({
        try: options.getToken,
        catch: () => "Could not refresh your session. Retry connection.",
      }),
    );
    if (options.signal.aborted) return Result.ok();
    if (!token) return Result.err("Your session has expired. Sign in again.");
    return (await options.establish(token)).mapError((error) => error.message);
  });
  if (options.signal.aborted) return;
  if (resumed.isErr()) {
    options.onError(resumed.error);
    return;
  }
  await options.onSignedIn();
}
