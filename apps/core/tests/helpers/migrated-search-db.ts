import { ConversationThreadStore } from "../../src/conversation/thread-store";
import { DiscordSearchStore } from "../../src/surface/store/discord-search-store";
import { migratedDbTemplate } from "./migrated-db-template";

/** Puts an empty Discord search and conversation index at `path` unless a file is already there. */
export const migratedSearchDb = migratedDbTemplate((path) => {
  new DiscordSearchStore(path).close();
  new ConversationThreadStore(path).close();
});
