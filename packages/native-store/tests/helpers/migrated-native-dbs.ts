import { Database } from "bun:sqlite";

import { NativeStore } from "../../src/store";
import { NativeSurfaceStore } from "../../src/store-surface";
import { migratedDbTemplate } from "../../../utils/tests/helpers/migrated-db-template";

export const migratedNativeDb = migratedDbTemplate((path) => {
  const database = new Database(path);
  const store = new NativeStore(database);
  store.initialize().unwrap();
  new NativeSurfaceStore(database, store).initialize().unwrap();
  store.close();
});
