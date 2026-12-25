export class FakeS3Client {
  readonly values = new Map<string, Uint8Array>();
  readonly writes: Array<{ readonly key: string; readonly acl?: string }> = [];
  readonly fetches: Array<{ readonly key: string; readonly method: string }> = [];
  failExists?: Error;
  failList?: Error;
  failSinkAbort = false;
  maxListKeys?: number;
  ambiguousContentWrite = false;
  ambiguousKeyIncludes?: string;
  failKeyIncludesBeforeWrite?: string;
  blockContentCopy?: Promise<void>;
  notifyContentCopy?: () => void;
  notifySinkWrite?: () => void;
  notifySinkAbort?: () => void;
  flushSink?: () => Promise<number>;
  blockReservationState?: string;
  blockReservationWrite?: Promise<void>;

  async exists(key: string): Promise<boolean> {
    if (this.failExists !== undefined) throw this.failExists;
    return this.values.has(key);
  }

  presign(key: string): string {
    return `https://fake-s3.invalid/${encodeURIComponent(key)}`;
  }

  readonly fetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = input instanceof Request ? input.url : input.toString();
    const key = decodeURIComponent(new URL(url).pathname.slice(1));
    const method = init?.method ?? (input instanceof Request ? input.method : "GET");
    this.fetches.push({ key, method });
    if (method === "GET") {
      const value = this.values.get(key);
      return value === undefined
        ? new Response(null, { status: 404 })
        : new Response(value.slice(), { status: 200 });
    }
    if (
      this.failKeyIncludesBeforeWrite !== undefined &&
      key.includes(this.failKeyIncludesBeforeWrite)
    ) {
      this.failKeyIncludesBeforeWrite = undefined;
      throw new Error("controlled conditional write failed before commit");
    }
    const copySource = new Headers(init?.headers).get("x-amz-copy-source");
    if (method === "PUT" && copySource !== null) {
      const sourcePath = decodeURIComponent(copySource).replace(/^\//u, "");
      const sourceKey = sourcePath.slice(sourcePath.indexOf("/") + 1);
      const source = this.values.get(sourceKey);
      if (source === undefined) return new Response(null, { status: 404 });
      this.notifyContentCopy?.();
      if (this.blockContentCopy !== undefined) await this.blockContentCopy;
      this.values.set(key, source.slice());
      if (this.ambiguousContentWrite) {
        this.ambiguousContentWrite = false;
        throw new Error("connection closed after copy response was lost");
      }
      return new Response("<CopyObjectResult />", { status: 200 });
    }
    const bytes = new Uint8Array(await new Response(init?.body).arrayBuffer());
    const text = new TextDecoder().decode(bytes);
    if (new Headers(init?.headers).get("if-none-match") === "*" && this.values.has(key)) {
      return new Response(null, { status: 412 });
    }
    if (
      this.blockReservationState !== undefined &&
      text.includes(`"state":"${this.blockReservationState}"`) &&
      this.blockReservationWrite !== undefined
    ) {
      await this.blockReservationWrite;
    }
    this.values.set(key, bytes);
    if (this.ambiguousKeyIncludes !== undefined && key.includes(this.ambiguousKeyIncludes)) {
      this.ambiguousKeyIncludes = undefined;
      throw new Error("connection closed after conditional PUT committed");
    }
    return new Response(null, { status: 200 });
  };

  file(key: string) {
    return {
      text: async () => {
        return new TextDecoder().decode(this.values.get(key) ?? new Uint8Array());
      },
      stream: () => {
        const value = this.values.get(key) ?? new Uint8Array();
        return new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(value.slice());
            controller.close();
          },
        });
      },
      writer: (options?: { readonly acl?: string }) => {
        this.writes.push({ key, acl: options?.acl });
        const chunks: Uint8Array[] = [];
        return {
          write: (chunk: Uint8Array) => {
            this.notifySinkWrite?.();
            chunks.push(chunk.slice());
            return chunk.byteLength;
          },
          flush: () => this.flushSink?.() ?? 0,
          end: async (error?: Error) => {
            if (error !== undefined) {
              this.notifySinkAbort?.();
              if (this.failSinkAbort) throw error;
              return 0;
            }
            const length = chunks.reduce((total, chunk) => total + chunk.byteLength, 0);
            const bytes = new Uint8Array(length);
            let offset = 0;
            for (const chunk of chunks) {
              bytes.set(chunk, offset);
              offset += chunk.byteLength;
            }
            this.values.set(key, bytes);
            return length;
          },
        };
      },
    };
  }

  async write(key: string, data: string, options?: { readonly acl?: string }): Promise<number> {
    this.writes.push({ key, acl: options?.acl });
    const bytes = new TextEncoder().encode(data);
    if (
      this.failKeyIncludesBeforeWrite !== undefined &&
      key.includes(this.failKeyIncludesBeforeWrite)
    ) {
      this.failKeyIncludesBeforeWrite = undefined;
      throw new Error("controlled write failed before commit");
    }
    this.values.set(key, bytes);
    if (this.ambiguousKeyIncludes !== undefined && key.includes(this.ambiguousKeyIncludes)) {
      this.ambiguousKeyIncludes = undefined;
      throw new Error("connection closed after control-plane PUT committed");
    }
    return bytes.byteLength;
  }

  async delete(key: string): Promise<void> {
    this.values.delete(key);
  }

  async stat(key: string) {
    return {
      size: this.values.get(key)?.byteLength ?? 0,
      lastModified: new Date(),
      etag: "provider-etag-is-not-a-content-digest",
      type: "application/octet-stream",
    };
  }

  async list(input?: {
    readonly prefix?: string;
    readonly maxKeys?: number;
    readonly startAfter?: string;
  }) {
    if (this.failList !== undefined) {
      const error = this.failList;
      this.failList = undefined;
      throw error;
    }
    const keys = [...this.values.keys()]
      .filter((key) => key.startsWith(input?.prefix ?? ""))
      .filter((key) => input?.startAfter === undefined || key > input.startAfter)
      .sort();
    const limit = Math.min(input?.maxKeys ?? 1_000, this.maxListKeys ?? 1_000);
    return {
      contents: keys.slice(0, limit).map((key) => ({
        key,
        size: this.values.get(key)?.byteLength,
        eTag: "not-sha256",
      })),
      isTruncated: keys.length > limit,
    };
  }
}
