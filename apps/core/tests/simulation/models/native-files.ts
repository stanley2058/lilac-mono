import type {
  ClientScope,
  NativeProduction,
  SimulatedClient,
  WebCache,
} from "../native-production";
import type { Attachment, FieldDraft, UploadPool, UploadReference } from "../web-production";

const EMPTY: FieldDraft = { text: "", skillIds: [], attachments: [] };

export function fileName({ file, reference }: Attachment): string {
  return file?.name ?? reference!.name;
}

type PageFilesInput = {
  readonly native: NativeProduction;
  readonly client: SimulatedClient;
  readonly cache: WebCache;
  readonly scope: ClientScope;
  readonly generationOf: (threadId: string) => number | undefined;
  readonly warn: (message: string) => void;
  /** Told of each file that the page shows as uploaded in full. */
  readonly onReady: (threadId: string, reference: UploadReference) => void;
};

/**
 * The fields of a page with their files. The order of the steps repeats `Chat.tsx` and `App.tsx`, as in
 * `NativePage`.
 */
export class PageFiles {
  readonly pool: UploadPool;
  readonly #ends: ReadonlyArray<() => void>;
  /** What the page has in memory. The browser stores a file only when Core has it in full. */
  readonly #fields = new Map<string, FieldDraft>();

  constructor(private readonly input: PageFilesInput) {
    const { native, client } = input;
    this.pool = new native.web.uploads.UploadPool(client, native.web.http.uploadResource);
    this.#ends = [
      this.pool.start(),
      this.pool.subscribeReady((threadId, attachment) => this.#ready(threadId, attachment)),
    ];
  }

  /** The page no longer tries failed uploads again, and does not hear how the others end. Those go on. */
  stop(): void {
    for (const end of this.#ends) end();
  }

  /** `composerDraftOptions` in `queries.ts`. A page reads a field once, even if another tab writes later. */
  async read(threadId: string): Promise<FieldDraft> {
    const saved =
      this.#fields.get(threadId) ?? (await this.input.cache.readDraft(this.input.scope, threadId));
    // What the user writes in the meantime counts.
    const known = this.#fields.get(threadId);
    if (known) return known;
    const attachments = saved.attachmentReferences?.map(({ key }) => key) ?? [];
    const field = { ...saved, attachments };
    this.#fields.set(threadId, field);
    return field;
  }

  write(threadId: string, change: Partial<FieldDraft>): void {
    const { cache, scope, warn } = this.input;
    const field = { ...(this.#fields.get(threadId) ?? EMPTY), ...change };
    this.#fields.set(threadId, field);
    void cache.saveDraft(scope, threadId, field).catch((error: unknown) => warn(String(error)));
  }

  empty(threadId: string): void {
    this.write(threadId, { ...EMPTY, attachmentReferences: undefined });
  }

  forget(threadId: string): void {
    this.#fields.delete(threadId);
  }

  /** The conversations whose field the page has shown. */
  get fields(): ReadonlyMap<string, FieldDraft> {
    return this.#fields;
  }

  /** The files that the field shows. */
  of(threadId: string): readonly Attachment[] {
    const { attachments, attachmentReferences } = this.#fields.get(threadId) ?? EMPTY;
    const { draftAttachments } = this.input.native.web.references;
    return draftAttachments(attachments, attachmentReferences, this.pool.get(threadId));
  }

  /** `addDraftAttachments` in `Chat` */
  add(threadId: string, file: File): boolean {
    const historyGeneration = this.input.generationOf(threadId);
    if (historyGeneration === undefined) return false;
    const key = this.pool.add(threadId, file, historyGeneration);
    const { attachments } = this.#fields.get(threadId) ?? EMPTY;
    this.write(threadId, { attachments: [...attachments, key] });
    return true;
  }

  /** `composerRemoveAttachment` in `Chat` */
  remove(threadId: string, key: string): void {
    const { attachments, attachmentReferences } = this.#fields.get(threadId) ?? EMPTY;
    this.pool.remove(threadId, key);
    this.write(threadId, {
      attachments: attachments.filter((id) => id !== key),
      attachmentReferences: attachmentReferences?.filter((item) => item.key !== key),
    });
  }

  /** `composerRetryAttachment` in `Chat` */
  retry(threadId: string, key: string): void {
    const attachment = this.pool.get(threadId).find((item) => item.key === key);
    const historyGeneration = this.input.generationOf(threadId);
    if (!attachment?.file || historyGeneration === undefined) return;
    const { canUseStagedUpload } = this.input.native.web.references;
    if (attachment.staging && canUseStagedUpload(attachment.staging, threadId, historyGeneration))
      return this.pool.retry(threadId, key);
    const { attachmentReferences } = this.#fields.get(threadId) ?? EMPTY;
    this.pool.remove(threadId, key);
    this.pool.add(threadId, attachment.file, historyGeneration, key);
    this.write(threadId, {
      attachmentReferences: attachmentReferences?.filter((item) => item.key !== key),
    });
  }

  /** `attachmentAvailable` in `Chat` */
  isAvailable(threadId: string, attachment: Attachment): boolean {
    const { attachmentStaging, canUseStagedUpload } = this.input.native.web.references;
    if (this.pool.isPublished(attachment.resourceId)) return true;
    return canUseStagedUpload(
      attachmentStaging(attachment),
      threadId,
      this.input.generationOf(threadId),
    );
  }

  /** The user takes away what the page can no longer send. */
  removeMissing(threadId: string): void {
    for (const item of this.of(threadId))
      if (!this.isAvailable(threadId, item)) this.remove(threadId, item.key);
  }

  /** The first steps of `prepareInput` in `Chat` */
  async resolve(
    threadId: string,
    attachments: readonly Attachment[],
    retryFailed = true,
  ): Promise<readonly string[] | { readonly error: string }> {
    const { resolveAttachmentIds } = this.input.native.web.uploads;
    const ids = await resolveAttachmentIds(this.pool, threadId, attachments, retryFailed);
    if (ids.some((id) => !id))
      return {
        error: "A file could not be prepared. Retry this message to retry its upload.",
      };
    return [...new Set(ids as readonly string[])];
  }

  release(threadId: string, attachments: readonly Attachment[]): void {
    for (const { key } of attachments) this.pool.release(threadId, key);
  }

  /** The end of the listener for finished uploads in `App`, which stores the message before it. */
  #ready(threadId: string, attachment: Attachment): void {
    const reference = this.input.native.web.references.readyUploadReference(attachment);
    if (!reference) return;
    this.onReady(threadId, reference);
    this.input.onReady(threadId, reference);
    const field = this.#fields.get(threadId);
    if (!field?.attachments.includes(reference.key)) return;
    const others = field.attachmentReferences?.filter(({ key }) => key !== reference.key) ?? [];
    this.write(threadId, { attachmentReferences: [...others, reference] });
  }

  /** The page stores the message that waits for this file. */
  onReady = (_threadId: string, _reference: UploadReference): void => {};
}
