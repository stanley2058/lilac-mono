import { ConversationThreadStore } from "../../src/thread-store";
import { DiscordSearchStore } from "@stanley2058/lilac-discord-store/discord-search-store";
import { migratedDbTemplate } from "../../../utils/tests/helpers/migrated-db-template";

export const migratedSearchDb = migratedDbTemplate((path) => {
  new DiscordSearchStore(path).close();
  new ConversationThreadStore(path).close();
});
