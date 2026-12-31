import path from "node:path";
import type { SimulatedClient, WebDraft } from "./native-production";

/** `UploadReference` of the page: a file that Core has in full. */
export type UploadReference = {
  readonly key: string;
  readonly resourceId: string;
  readonly name: string;
  readonly type: string;
  readonly size: number;
  readonly staging?: Staging;
};

type Staging = {
  readonly threadId: string;
  readonly historyGeneration: number;
  readonly expiresAt: number;
};

/** `Attachment` of the page: a file in the field or with a message. */
export type Attachment = {
  readonly key: string;
  readonly resourceId?: string;
  readonly reservation: Promise<string | undefined>;
  readonly state: "reserving" | "uploading" | "ready" | "failed";
  readonly error?: string;
  readonly file?: File;
  readonly reference?: UploadReference;
  readonly staging?: Staging;
};

/** What the page keeps for the field of one conversation. */
export type FieldDraft = WebDraft & {
  /** The keys of the files, in the order in which the user added them. */
  readonly attachments: readonly string[];
  readonly attachmentReferences?: readonly UploadReference[];
};

export type UploadPool = {
  start(): () => void;
  add(threadId: string, file: File, historyGeneration?: number, key?: string): string;
  retry(threadId: string, key: string): void;
  release(threadId: string, key: string): void;
  remove(threadId: string, key: string): void;
  get(threadId: string): readonly Attachment[];
  subscribeReady(listener: (threadId: string, attachment: Attachment) => void): () => void;
  markPublished(ids: readonly string[]): void;
  isPublished(id: string | undefined): boolean;
};

type Upload = (
  resourceId: string,
  file: File,
  onProgress: (fraction: number) => void,
  signal?: AbortSignal,
) => Promise<void>;

export type WebProduction = {
  readonly uploads: {
    readonly UploadPool: new (client: SimulatedClient, upload: Upload) => UploadPool;
    resolveAttachmentIds(
      pool: UploadPool,
      threadId: string,
      attachments: readonly Attachment[],
      retryFailed: boolean,
    ): Promise<ReadonlyArray<string | undefined>>;
  };
  readonly references: {
    readyUploadReference(attachment: Attachment): UploadReference | undefined;
    attachmentStaging(attachment: Attachment): Staging | undefined;
    canUseStagedUpload(
      staging: Staging | undefined,
      threadId: string,
      historyGeneration: number | undefined,
    ): boolean;
    draftAttachments(
      keys: readonly string[],
      references: readonly UploadReference[] | undefined,
      uploads: readonly Attachment[],
    ): readonly Attachment[];
  };
  readonly http: {
    readonly uploadResource: Upload;
    /** The page tries again on its own, so its user can wait. */
    readonly UPLOAD_ALREADY_ACTIVE_ERROR: string;
    resourceUrl(resourceId: string): string;
  };
};

export async function loadWebProduction(root: string): Promise<WebProduction> {
  const load = <Name extends keyof WebProduction>(file: string): Promise<WebProduction[Name]> =>
    import(path.join(root, "apps/web/src", file));
  return {
    uploads: await load<"uploads">("uploads.ts"),
    references: await load<"references">("attachment-reference.ts"),
    http: await load<"http">("http.ts"),
  };
}
