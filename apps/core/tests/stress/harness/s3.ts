import { copyFile, mkdir, readdir, rename, rm } from "node:fs/promises";
import path from "node:path";
import { caseDirectory } from "./core";

const BUCKET = "stress";

function xml(root: string, content = ""): Response {
  return new Response(`<?xml version="1.0"?><${root}>${content}</${root}>`, {
    headers: { "content-type": "application/xml" },
  });
}

/** The part of S3 that Core uses, with its objects on disk. */
export class FakeS3 {
  private endpoint = "";
  private uploads = 0;
  /** How long the server takes to answer each 5 MiB part of an upload, as a slow connection does. */
  partMs = 0;

  private constructor(
    private readonly directory: string,
    private readonly cleanup: AsyncDisposableStack,
  ) {}

  static async start(): Promise<FakeS3> {
    const cleanup = new AsyncDisposableStack();
    const directory = await caseDirectory(cleanup);
    await mkdir(path.join(directory, "objects"));
    const s3 = new FakeS3(directory, cleanup);
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      idleTimeout: 0,
      maxRequestBodySize: 2 ** 32,
      fetch: (request) => s3.handle(request, new URL(request.url)),
    });
    cleanup.defer(() => server.stop(true));
    s3.endpoint = server.url.href.replace(/\/$/u, "");
    return s3;
  }

  stop(): Promise<void> {
    return this.cleanup.disposeAsync();
  }

  coreConfig(): Record<string, unknown> {
    return {
      kind: "s3",
      bucket: BUCKET,
      prefix: "blobs",
      endpoint: this.endpoint,
      region: "us-east-1",
      accessKeyIdEnv: "STRESS_S3_KEY_ID",
      secretAccessKeyEnv: "STRESS_S3_KEY",
      forcePathStyle: true,
    };
  }

  coreEnv(): Record<string, string> {
    return { STRESS_S3_KEY_ID: "stress", STRESS_S3_KEY: "stress" };
  }

  private async keys(): Promise<string[]> {
    const names = await readdir(path.join(this.directory, "objects"));
    return names.map(decodeURIComponent).toSorted();
  }

  private file(key: string): string {
    return path.join(this.directory, "objects", encodeURIComponent(key));
  }

  private async handle(request: Request, url: URL): Promise<Response> {
    const key = decodeURIComponent(url.pathname).slice(`/${BUCKET}/`.length);
    const query = url.searchParams;
    const file = Bun.file(this.file(key));
    const upload = query.get("uploadId");
    switch (request.method) {
      case "HEAD":
        if (!(await file.exists())) return new Response(null, { status: 404 });
        return new Response(null, {
          headers: { "content-length": String(file.size), etag: '"x"' },
        });
      case "GET":
        if (query.has("list-type")) return this.list(query);
        if (await file.exists()) return new Response(file);
        return new Response("<Error><Code>NoSuchKey</Code></Error>", { status: 404 });
      case "DELETE":
        if (upload) await rm(path.join(this.directory, upload), { recursive: true, force: true });
        else await rm(this.file(key), { force: true });
        return new Response(null, { status: 204 });
      case "POST":
        if (!upload) return xml("InitiateMultipartUploadResult", this.startUpload());
        await this.join(upload, key);
        return xml("CompleteMultipartUploadResult", '<ETag>"x"</ETag>');
      case "PUT":
        return this.put(request, key, upload, query.get("partNumber"));
      default:
        return new Response(null, { status: 405 });
    }
  }

  private async put(
    request: Request,
    key: string,
    upload: string | null,
    part: string | null,
  ): Promise<Response> {
    const ok = () => new Response(null, { headers: { etag: '"x"' } });
    if (upload && part) {
      await Bun.write(this.part(upload, Number(part)), request);
      // test-wait-justification: the pause is the speed of the connection, which is what the case tests
      if (this.partMs) await Bun.sleep(this.partMs);
      return ok();
    }
    const source = request.headers.get("x-amz-copy-source");
    if (source) {
      await copyFile(
        this.file(decodeURIComponent(source).slice(`/${BUCKET}/`.length)),
        this.file(key),
      );
      return xml("CopyObjectResult", '<ETag>"x"</ETag>');
    }
    if (request.headers.has("if-none-match") && (await Bun.file(this.file(key)).exists()))
      return new Response(null, { status: 412 });
    await Bun.write(this.file(key), await request.arrayBuffer());
    return ok();
  }

  private startUpload(): string {
    return `<UploadId>upload-${++this.uploads}</UploadId>`;
  }

  private part(upload: string, number: number): string {
    return path.join(this.directory, upload, String(number).padStart(5, "0"));
  }

  private async join(upload: string, key: string): Promise<void> {
    const directory = path.join(this.directory, upload);
    const parts = (await readdir(directory)).toSorted();
    const joined = path.join(directory, "joined");
    const sink = Bun.file(joined).writer();
    for (const part of parts)
      for await (const chunk of Bun.file(path.join(directory, part)).stream()) {
        await sink.write(chunk);
        await sink.flush();
      }
    await sink.end();
    await rename(joined, this.file(key));
    await rm(directory, { recursive: true });
  }

  private async list(query: URLSearchParams): Promise<Response> {
    const prefix = query.get("prefix") ?? "";
    const after = query.get("start-after") ?? "";
    const limit = Number(query.get("max-keys") ?? 1_000);
    const keys = (await this.keys()).filter((key) => key.startsWith(prefix) && key > after);
    const page = keys.slice(0, limit).map((key) => `<Contents><Key>${key}</Key></Contents>`);
    return xml(
      "ListBucketResult",
      `<IsTruncated>${keys.length > limit}</IsTruncated>${page.join("")}`,
    );
  }
}
