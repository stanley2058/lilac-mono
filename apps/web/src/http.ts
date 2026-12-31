import { createNativeHttpRPC } from "@stanley2058/lilac-client";
import { ORPCError } from "@orpc/client";
import {
  SESSION_REQUIRED_ERROR,
  VOICE_TRANSCRIPTION_PATH,
  bootstrapReplySchema,
  voiceTranscriptionReplySchema,
  type BootstrapInput,
  type BootstrapReply,
  type VoiceTranscriptionReply,
} from "@stanley2058/lilac-client-protocol";
import { Result, TaggedError } from "better-result";
import { z } from "zod";

export class WebRequestFailed extends TaggedError("WebRequestFailed")<{
  code: "unauthenticated" | "forbidden" | "unavailable" | "incompatible" | "canceled";
  message: string;
}> {}
export const authInfoSchema = z.strictObject({
  provider: z.enum(["local", "clerk"]),
  publishableKey: z.string().optional(),
  issuer: z.string().optional(),
  oauthClientId: z.string().optional(),
});
export type AuthInfo = z.infer<typeof authInfoSchema>;

function failed(code: WebRequestFailed["code"], message: string): WebRequestFailed {
  return new WebRequestFailed({ code, message });
}

export function nativeWebHttpFailure(error: WebRequestFailed): never {
  switch (error.code) {
    case "unauthenticated":
      throw new ORPCError("UNAUTHENTICATED", { message: error.message });
    case "forbidden":
      throw new ORPCError("FORBIDDEN", { message: error.message });
    case "canceled":
      throw new ORPCError("CLIENT_CLOSED_REQUEST", { message: error.message });
    case "incompatible":
      throw new ORPCError("BAD_GATEWAY", { message: error.message });
    case "unavailable":
      throw new ORPCError("SERVICE_UNAVAILABLE", { message: error.message });
  }
}

function httpValue<T>(result: Result<T, WebRequestFailed>): T {
  if (result.isErr()) {
    return nativeWebHttpFailure(result.error);
  }
  return result.value;
}

function responseStatus(response: Response): Result<Response, WebRequestFailed> {
  if (response.status === 401) return Result.err(failed("unauthenticated", "Sign in to continue"));
  if (response.status === 403)
    return Result.err(failed("forbidden", "The owner has not added this account"));
  if (!response.ok) return Result.err(failed("unavailable", "Could not connect to Lilac"));
  return Result.ok(response);
}

function request(
  url: string | URL,
  init: RequestInit = {},
): Promise<Result<Response, WebRequestFailed>> {
  return Result.tryPromise({
    try: () => fetch(url, { ...init, credentials: "same-origin", cache: "no-store" }),
    catch: () =>
      init.signal?.aborted
        ? failed("canceled", "Request canceled")
        : failed("unavailable", "Could not connect to Lilac"),
  });
}

export function decodeWebBootstrap(value: unknown): Result<BootstrapReply, WebRequestFailed> {
  const parsed = bootstrapReplySchema.safeParse(value);
  if (!parsed.success)
    return Result.err(
      failed("incompatible", "Client and server versions differ. Reload to update."),
    );
  return Result.ok(parsed.data);
}

const coreErrorSchema = z.object({ error: z.string() });

export function decodeWebError(value: unknown): Result<string, undefined> {
  const parsed = coreErrorSchema.safeParse(value);
  return parsed.success ? Result.ok(parsed.data.error) : Result.err(undefined);
}

/** The page deletes the drafts of a user without a session, so only Core can say that there is none. */
async function sessionStatus(response: Response): Promise<Result<Response, WebRequestFailed>> {
  if (response.status !== 401) return responseStatus(response);
  const body = await Result.tryPromise({
    try: (): Promise<unknown> => response.json(),
    catch: () => undefined,
  });
  const said = decodeWebError(body.unwrapOr(undefined)).unwrapOr(undefined);
  if (said === SESSION_REQUIRED_ERROR) return responseStatus(response);
  return Result.err(failed("unavailable", "Could not connect to Lilac"));
}

async function bootstrapResult(
  input: BootstrapInput,
  signal?: AbortSignal,
): Promise<Result<BootstrapReply, WebRequestFailed>> {
  const url = new URL("/api/bootstrap", location.origin);
  if (input.threadId) url.searchParams.set("threadId", input.threadId);
  if (input.checkpoint) url.searchParams.set("checkpoint", JSON.stringify(input.checkpoint));
  if (input.catalogRevision) url.searchParams.set("catalogRevision", input.catalogRevision);
  return Result.gen(async function* () {
    const response = yield* Result.await(request(url, { signal }));
    yield* Result.await(sessionStatus(response));
    const body = yield* Result.await(
      Result.tryPromise({
        try: (): Promise<unknown> => response.json(),
        catch: () => failed("incompatible", "Client and server versions differ. Reload to update."),
      }),
    );
    return decodeWebBootstrap(body);
  });
}

export async function readBootstrap(
  input: BootstrapInput,
  signal?: AbortSignal,
): Promise<BootstrapReply> {
  return httpValue(await bootstrapResult(input, signal));
}

export function openNativeHttp() {
  return createNativeHttpRPC({ url: new URL("/api/rpc", location.origin) });
}

export function openNativeSocket(): WebSocket {
  const url = new URL("/api/socket", location.origin);
  url.protocol = location.protocol === "https:" ? "wss:" : "ws:";
  return new WebSocket(url);
}

export function decodeWebAuthInfo(value: unknown): Result<AuthInfo, WebRequestFailed> {
  const parsed = authInfoSchema.safeParse(value);
  if (!parsed.success)
    return Result.err(failed("incompatible", "Authentication settings are incompatible"));
  return Result.ok(parsed.data);
}

export async function readAuthInfo(): Promise<Result<AuthInfo, WebRequestFailed>> {
  return Result.gen(async function* () {
    const response = yield* Result.await(request("/api/auth/info"));
    yield* responseStatus(response);
    const body = yield* Result.await(
      Result.tryPromise({
        try: (): Promise<unknown> => response.json(),
        catch: () => failed("incompatible", "Authentication settings are incompatible"),
      }),
    );
    return decodeWebAuthInfo(body);
  });
}

export async function localLogin(
  username: string,
  password: string,
): Promise<Result<void, WebRequestFailed>> {
  const encoded = new TextEncoder().encode(`${username}:${password}`);
  let bytes = "";
  for (const byte of encoded) bytes += String.fromCharCode(byte);
  return Result.gen(async function* () {
    const response = yield* Result.await(
      request("/api/auth/login", {
        method: "POST",
        headers: { authorization: `Basic ${btoa(bytes)}` },
      }),
    );
    if (!response.ok)
      return Result.err(
        failed("unauthenticated", "Sign-in failed. Check your username and password."),
      );
    return Result.ok();
  });
}

/**
 * `created` means this browser now holds a different session, which can belong to another account.
 */
export async function exchangeSession(
  token?: string,
): Promise<Result<{ created: boolean }, WebRequestFailed>> {
  const headers = token ? { authorization: `Bearer ${token}` } : undefined;
  const response = await request("/api/auth/session", { method: "POST", headers });
  return response
    .andThen(responseStatus)
    .andThen(() => response.map(({ status }) => ({ created: status === 201 })));
}

export async function linkWebSession(token: string | null): Promise<{ created: boolean }> {
  return httpValue(
    token
      ? await exchangeSession(token)
      : Result.err(failed("unauthenticated", "Sign in to continue")),
  );
}

/** Throws when the server could not decide. */
export async function establishWebSession(token?: string): Promise<boolean> {
  const result = await exchangeSession(token);
  if (result.isErr()) {
    return result.error.code === "unauthenticated" || result.error.code === "forbidden"
      ? false
      : nativeWebHttpFailure(result.error);
  }
  return true;
}

const devicesSchema = z.strictObject({
  devices: z.array(
    z.strictObject({
      id: z.string(),
      name: z.string(),
      mobile: z.boolean(),
      current: z.boolean(),
      lastUsedAt: z.number(),
    }),
  ),
});
export type SignedInDevice = z.infer<typeof devicesSchema>["devices"][number];

function decodeWebDevices(value: unknown): Result<SignedInDevice[], WebRequestFailed> {
  const parsed = devicesSchema.safeParse(value);
  return parsed.success
    ? Result.ok(parsed.data.devices)
    : Result.err(failed("incompatible", "Client and server versions differ. Reload to update."));
}

export async function readSignedInDevices(signal?: AbortSignal): Promise<SignedInDevice[]> {
  const result = await Result.gen(async function* () {
    const response = yield* Result.await(request("/api/auth/devices", { signal }));
    yield* responseStatus(response);
    const body = yield* Result.await(
      Result.tryPromise({
        try: (): Promise<unknown> => response.json(),
        catch: () => failed("incompatible", "Client and server versions differ. Reload to update."),
      }),
    );
    return decodeWebDevices(body);
  });
  return httpValue(result);
}

export async function logoutDeviceHttp(id: string): Promise<Result<void, WebRequestFailed>> {
  const response = await request(`/api/auth/devices/${encodeURIComponent(id)}`, {
    method: "DELETE",
  });
  return response.andThen(responseStatus).map(() => undefined);
}

export async function logoutEverywhereHttp(): Promise<Result<void, WebRequestFailed>> {
  const response = await request("/api/auth/logout-all", { method: "POST" });
  return response.andThen(responseStatus).map(() => undefined);
}

export async function logoutHttp(): Promise<Result<void, WebRequestFailed>> {
  return Result.gen(async function* () {
    const response = yield* Result.await(request("/api/auth/logout", { method: "POST" }));
    if (response.status === 401) return Result.ok();
    yield* responseStatus(response);
    return Result.ok();
  });
}

export const UPLOAD_INTERRUPTED_ERROR = "Upload interrupted. Retry this file.";
export const UPLOAD_ALREADY_ACTIVE_ERROR = "This file is already uploading";
export const UPLOAD_REFUSED_ERROR = "Upload expired. Retry this file.";
export const UPLOAD_FORBIDDEN_ERROR = "You no longer have access to this thread";

/** What Core says about an upload that conflicts with the state of its file. */
function uploadConflict(xhr: XMLHttpRequest): string | undefined {
  // Core has deleted the upload, for example with its conversation.
  if (xhr.status === 404) return UPLOAD_REFUSED_ERROR;
  if (xhr.status !== 409) return undefined;
  return Result.try({
    try: (): unknown => JSON.parse(xhr.responseText),
    catch: () => undefined,
  })
    .andThen(decodeWebError)
    .match({
      ok: (message) =>
        message === UPLOAD_ALREADY_ACTIVE_ERROR
          ? UPLOAD_ALREADY_ACTIVE_ERROR
          : UPLOAD_REFUSED_ERROR,
      err: () => undefined,
    });
}

function uploadResult(
  resourceId: string,
  file: File,
  onProgress: (fraction: number) => void,
  signal?: AbortSignal,
): Promise<Result<void, WebRequestFailed>> {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve(Result.err(failed("canceled", "Upload canceled")));
      return;
    }
    let xhr: XMLHttpRequest | undefined;
    let settled = false;
    const abort = () => xhr?.abort();
    const finish = (result: Result<void, WebRequestFailed>) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener("abort", abort);
      if (xhr) {
        xhr.onload = null;
        xhr.onerror = null;
        xhr.onabort = null;
        xhr.ontimeout = null;
        xhr.upload.onprogress = null;
      }
      resolve(result);
    };
    const started = Result.try({
      try: () => {
        const current = new XMLHttpRequest();
        xhr = current;
        current.open("PUT", `/api/uploads/${encodeURIComponent(resourceId)}`);
        current.withCredentials = true;
        current.setRequestHeader("content-type", file.type || "application/octet-stream");
        current.upload.onprogress = (event) => {
          if (event.lengthComputable && event.total > 0)
            onProgress(Math.min(1, Math.max(0, event.loaded / event.total)));
        };
        current.onerror = () => finish(Result.err(failed("unavailable", UPLOAD_INTERRUPTED_ERROR)));
        current.onabort = () => finish(Result.err(failed("canceled", "Upload canceled")));
        current.ontimeout = () =>
          finish(Result.err(failed("unavailable", UPLOAD_INTERRUPTED_ERROR)));
        current.onload = () => {
          if (current.status === 401) {
            finish(Result.err(failed("unauthenticated", "Sign in to upload this file")));
            return;
          }
          if (current.status === 403) {
            finish(Result.err(failed("forbidden", UPLOAD_FORBIDDEN_ERROR)));
            return;
          }
          const conflict = uploadConflict(current);
          if (conflict) {
            finish(Result.err(failed("unavailable", conflict)));
            return;
          }
          if (current.status < 200 || current.status >= 300) {
            finish(Result.err(failed("unavailable", "Upload failed. Retry this file.")));
            return;
          }
          onProgress(1);
          finish(Result.ok());
        };
        signal?.addEventListener("abort", abort, { once: true });
        current.send(file);
      },
      catch: () => failed("unavailable", UPLOAD_INTERRUPTED_ERROR),
    });
    started.match({ ok: () => undefined, err: (error) => finish(Result.err(error)) });
  });
}

export async function uploadResource(
  resourceId: string,
  file: File,
  onProgress: (fraction: number) => void,
  signal?: AbortSignal,
): Promise<void> {
  httpValue(await uploadResult(resourceId, file, onProgress, signal));
}

export function resourceUrl(resourceId: string): string {
  return `/api/resources/${encodeURIComponent(resourceId)}`;
}

const uploadIdPattern = z.regexes.uuid();

/** Other URLs, such as local previews and demo assets, pass through unchanged. */
export function displayImageUrl(href: string, size: "thumbnail" | "full" = "thumbnail"): string {
  const id = /\/api\/resources\/([^/?#]+)$/u.exec(href)?.[1];
  // Core serves these external files unresized, so a second URL would only download them again.
  if (!id || /^x[fo]_/u.test(id)) return href;
  if (size === "thumbnail") return `${href}/display`;
  return uploadIdPattern.test(id) ? `${href}/display?size=full` : href;
}

export function decodeWebVoiceTranscription(
  value: unknown,
): Result<VoiceTranscriptionReply, WebRequestFailed> {
  const parsed = voiceTranscriptionReplySchema.safeParse(value);
  if (!parsed.success)
    return Result.err(
      failed("incompatible", "Client and server versions differ. Reload to update."),
    );
  return Result.ok(parsed.data);
}

export function transcribeVoice(
  audio: Blob,
  signal?: AbortSignal,
): Promise<Result<VoiceTranscriptionReply, WebRequestFailed>> {
  return Result.gen(async function* () {
    const response = yield* Result.await(
      request(VOICE_TRANSCRIPTION_PATH, {
        method: "POST",
        body: audio,
        headers: { "content-type": audio.type || "audio/wav" },
        signal,
      }),
    );
    yield* responseStatus(response);
    const body = yield* Result.await(
      Result.tryPromise({
        try: (): Promise<unknown> => response.json(),
        catch: () => failed("incompatible", "Client and server versions differ. Reload to update."),
      }),
    );
    return decodeWebVoiceTranscription(body);
  });
}
