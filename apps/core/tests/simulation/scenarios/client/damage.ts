import type { Domain } from "../../engine/decisions";
import type { Checkpoint } from "../../native-production";

/** What production checks when it reads its cache. */
export const DAMAGES: Domain = ["unreadable-slot", "overlapping-slots", "slot-from-later"];

type StoredSlot = {
  threadKey: string;
  data: { revision: number; slot: { slotId: string; position: number; kind: string } };
};
type StoredThread = { key: string; checkpoint: Checkpoint };

/** Changes what the last life of the tab stored, in a way that no action of a user leads to. */
export async function damageCache(
  indexedDB: Pick<IDBFactory, "open">,
  damage: string,
): Promise<void> {
  const settled = <T>(request: IDBRequest<T>): Promise<T> =>
    new Promise((resolve, reject) => {
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
  const database = await settled(indexedDB.open("lilac-native-v1"));
  if (!database.objectStoreNames.contains("slots")) return database.close();
  const transaction = database.transaction(["threads", "slots"], "readwrite");
  const slots = transaction.objectStore("slots");
  const threads = transaction.objectStore("threads");
  const thread = ((await settled(threads.getAll())) as StoredThread[])[0];
  const newest = ((await settled(slots.getAll())) as StoredSlot[])
    .filter(({ threadKey }) => threadKey === thread?.key)
    .sort((a, b) => a.data.slot.position - b.data.slot.position)
    .at(-1);
  if (newest) {
    const { data } = newest;
    if (damage === "unreadable-slot") data.slot.kind = "unknown";
    if (damage === "slot-from-later") data.revision += 1_000;
    if (damage === "overlapping-slots") data.slot.position = 0;
    slots.put(newest);
  }
  await new Promise<void>((resolve) => {
    transaction.oncomplete = () => resolve();
  });
  database.close();
}
