import { lookup } from "node:dns/promises";
import { get as getHttp, type IncomingMessage } from "node:http";
import { get as getHttps } from "node:https";
import { BlockList, isIP } from "node:net";
import { Result, TaggedError } from "better-result";

export class PublicResourceFailure extends TaggedError("PublicResourceFailure")<{
  message: string;
}> {}
const unavailable = () => new PublicResourceFailure({ message: "Remote resource unavailable" });
const excluded = new BlockList();
for (const [address, prefix] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 3],
] as const)
  excluded.addSubnet(address, prefix, "ipv4");
const globalV6 = new BlockList();
globalV6.addSubnet("2000::", 3, "ipv6");
excluded.addSubnet("2001::", 23, "ipv6");
excluded.addSubnet("2001:db8::", 32, "ipv6");
excluded.addSubnet("2002::", 16, "ipv6");
excluded.addSubnet("3fff::", 20, "ipv6");

export function isPublicLinkAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) return !excluded.check(address, "ipv4");
  if (family === 6) return globalV6.check(address, "ipv6") && !excluded.check(address, "ipv6");
  return false;
}

export function linkPreviewUrl(value: string, base?: string): URL | undefined {
  if (!URL.canParse(value, base)) return undefined;
  const url = new URL(value, base);
  if (url.protocol !== "https:" && url.protocol !== "http:") return undefined;
  if (url.username || url.password || url.href.length > 8192) return undefined;
  url.hash = "";
  return url;
}

export type PublicResourceReply = { bytes: Buffer; mediaType: string; location?: string };
export type PublicResourceKind = "page" | "image";
const imageTypes = new Set([
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
  "image/avif",
  "image/svg+xml",
  "image/x-icon",
  "image/vnd.microsoft.icon",
  "image/bmp",
]);
export const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const MAX_PAGE_BYTES = 1_048_576;

// Pin the checked IP so DNS cannot rebind between validation and connection.
function pinnedRequestOptions(url: URL, address: PublicAddress, accept: string) {
  const hostname = url.hostname.replace(/^\[|\]$/gu, "");
  return {
    protocol: url.protocol,
    hostname: address.address,
    family: address.family,
    port: url.port || undefined,
    path: `${url.pathname}${url.search}`,
    // TLS server names cannot be IP addresses; the certificate is then checked against the address.
    ...(isIP(hostname) ? {} : { servername: hostname }),
    headers: { host: url.host, accept, "accept-encoding": "identity" },
    agent: false as const,
  };
}

export function requestPublicResource(
  url: URL,
  address: PublicAddress,
  signal: AbortSignal,
  kind: PublicResourceKind,
): Promise<Result<PublicResourceReply, PublicResourceFailure>> {
  const maxBytes = kind === "image" ? MAX_IMAGE_BYTES : MAX_PAGE_BYTES;
  return new Promise((resolve) => {
    const started = Result.try({
      try: () => {
        const get = url.protocol === "https:" ? getHttps : getHttp;
        return get(
          {
            ...pinnedRequestOptions(
              url,
              address,
              kind === "image" ? [...imageTypes].join(", ") : "text/html, application/xhtml+xml",
            ),
            signal,
          },
          (response) => {
            const status = response.statusCode ?? 0;
            if ([301, 302, 303, 307, 308].includes(status)) {
              const location = response.headers.location;
              resolve(
                location
                  ? Result.ok({ bytes: Buffer.alloc(0), mediaType: "", location })
                  : Result.err(unavailable()),
              );
              response.destroy();
              return;
            }
            const contentType = response.headers["content-type"]
              ?.split(";", 1)[0]
              ?.trim()
              .toLowerCase();
            if (
              status < 200 ||
              status >= 300 ||
              !contentType ||
              !(kind === "image"
                ? imageTypes.has(contentType)
                : ["text/html", "application/xhtml+xml"].includes(contentType))
            ) {
              resolve(Result.err(unavailable()));
              response.destroy();
              return;
            }
            if (kind === "image" && Number(response.headers["content-length"]) > maxBytes) {
              resolve(Result.err(unavailable()));
              response.destroy();
              return;
            }
            const chunks: Buffer[] = [];
            let bytes = 0;
            response.on("data", (chunk: Buffer) => {
              if (kind === "image" && bytes + chunk.length > maxBytes) {
                resolve(Result.err(unavailable()));
                response.destroy();
                return;
              }
              const remaining = maxBytes - bytes;
              if (remaining <= 0) return;
              chunks.push(chunk.subarray(0, remaining));
              bytes += chunk.length;
              if (kind === "page" && bytes >= maxBytes) {
                resolve(Result.ok({ bytes: Buffer.concat(chunks), mediaType: contentType }));
                response.destroy();
              }
            });
            response.on("end", () =>
              resolve(Result.ok({ bytes: Buffer.concat(chunks), mediaType: contentType })),
            );
            response.on("error", () => resolve(Result.err(unavailable())));
            response.on("aborted", () => resolve(Result.err(unavailable())));
          },
        );
      },
      catch: unavailable,
    });
    if (started.isErr()) {
      resolve(started);
      return;
    }
    started.value.on("error", () => resolve(Result.err(unavailable())));
  });
}

export type PublicAddress = { address: string; family: number };

export async function resolvePublicAddress(
  url: URL,
  signal: AbortSignal,
): Promise<Result<PublicAddress, PublicResourceFailure>> {
  return Result.gen(async function* () {
    if (signal.aborted) return Result.err(unavailable());
    const hostname = url.hostname.replace(/^\[|\]$/gu, "");
    let cancelLookup = () => {};
    const addressesResult = await Result.tryPromise({
      try: () =>
        Promise.race([
          lookup(hostname, { all: true }),
          new Promise<undefined>((resolve) => {
            cancelLookup = () => resolve(undefined);
            signal.addEventListener("abort", cancelLookup, { once: true });
            if (signal.aborted) cancelLookup();
          }),
        ]),
      catch: unavailable,
    });
    signal.removeEventListener("abort", cancelLookup);
    const addresses = yield* addressesResult;
    if (!addresses?.length || addresses.some(({ address }) => !isPublicLinkAddress(address)))
      return Result.err(unavailable());
    return Result.ok(addresses[0]!);
  });
}

export async function readPublicResource(url: URL, signal: AbortSignal, kind: PublicResourceKind) {
  return (await resolvePublicAddress(url, signal)).andThenAsync((address) =>
    requestPublicResource(url, address, signal, kind),
  );
}

const MAX_PUBLIC_REDIRECTS = 5;

function requestPinnedUrl(
  url: URL,
  address: PublicAddress,
  init: { accept: string; signal: AbortSignal },
): Promise<Result<Response, PublicResourceFailure>> {
  return new Promise((resolve) => {
    const started = Result.try({
      try: () => {
        const get = url.protocol === "https:" ? getHttps : getHttp;
        const options = pinnedRequestOptions(url, address, init.accept);
        return get(
          {
            ...options,
            // Some public sites refuse requests without a user agent.
            headers: { ...options.headers, "user-agent": navigator.userAgent },
            signal: init.signal,
          },
          (message) => {
            const encoding = message.headers["content-encoding"];
            // The request asks for an unencoded body, and nothing here decodes one.
            if (encoding && encoding !== "identity") {
              message.destroy();
              resolve(Result.err(unavailable()));
              return;
            }
            resolve(projectPinnedResponse(message));
          },
        );
      },
      catch: unavailable,
    });
    if (started.isErr()) {
      resolve(started);
      return;
    }
    started.value.on("error", () => resolve(Result.err(unavailable())));
  });
}

function streamMessage(message: IncomingMessage): ReadableStream<Uint8Array> {
  const chunks: AsyncIterator<Buffer> = message[Symbol.asyncIterator]();
  return new ReadableStream({
    async pull(controller) {
      const chunk = await chunks.next();
      if (chunk.done) return controller.close();
      controller.enqueue(chunk.value);
    },
    cancel() {
      message.destroy();
    },
  });
}

function projectPinnedResponse(message: IncomingMessage): Result<Response, PublicResourceFailure> {
  return Result.try({
    try: () => {
      const status = message.statusCode ?? 502;
      const headers = new Headers();
      for (const name of ["content-type", "content-length", "location"]) {
        const value = message.headers[name];
        if (typeof value === "string") headers.set(name, value);
      }
      const bodyless = [204, 205, 304].includes(status);
      if (bodyless) message.resume();
      const body = bodyless ? null : streamMessage(message);
      return new Response(body, { status, headers });
    },
    catch: unavailable,
  });
}

/** Fetches a URL like `fetch`, but every hop connects only to an address checked as public. */
export async function fetchPublicUrl(
  href: string,
  init: { accept: string; signal: AbortSignal },
  resolveAddress = resolvePublicAddress,
): Promise<Result<Response, PublicResourceFailure>> {
  return Result.gen(async function* () {
    let url = linkPreviewUrl(href);
    for (let redirects = 0; url && redirects <= MAX_PUBLIC_REDIRECTS; redirects++) {
      const address = yield* Result.await(resolveAddress(url, init.signal));
      const response: Response = yield* Result.await(requestPinnedUrl(url, address, init));
      const location = response.headers.get("location");
      if (![301, 302, 303, 307, 308].includes(response.status) || !location)
        return Result.ok(response);
      yield* Result.await(
        Result.tryPromise({ try: async () => response.body?.cancel(), catch: unavailable }),
      );
      url = linkPreviewUrl(location, url.href);
    }
    return Result.err(unavailable());
  });
}
