import { createMemoryBlobStore } from "../../src/factories";
import { type BlobStore } from "../../src/contracts";

let sharedBlobStore: Promise<BlobStore> | undefined;

export function getTestBlobStore(): Promise<BlobStore> {
  sharedBlobStore ??= createMemoryBlobStore().then((created) => created.unwrap());
  return sharedBlobStore;
}
