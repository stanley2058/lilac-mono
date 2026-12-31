import { SnowflakeUtil, type Collection, type Message } from "discord.js";

const PAGE_SIZE = 100;
/** How far the clock of Core can be ahead of the one that Discord dates its messages with. */
const CLOCK_DIFFERENCE_MS = 60_000;

/** An ID that is older than every message that Core has posted since then. */
export function idBefore(postedAt: number): string {
  const timestamp = postedAt - CLOCK_DIFFERENCE_MS - 1;
  return SnowflakeUtil.generate({ timestamp }).toString();
}

type ReadPage = (options: {
  readonly after?: string;
  readonly limit: number;
}) => Promise<Collection<string, Message>>;

/** The messages of a channel, read once for each page, to find what an earlier start of Core has posted. */
export class EarlierMessages {
  readonly #pages = new Map<string | undefined, Collection<string, Message>>();

  constructor(private readonly read: ReadPage) {}

  /** Looks at the newest messages, and behind each of the IDs when the channel has more than these. */
  async find(
    isIt: (message: Message) => boolean,
    behind: readonly string[],
  ): Promise<Message | null> {
    const newest = await this.#page(undefined);
    const found = newest.find(isIt);
    if (found) return found;
    if (newest.size < PAGE_SIZE) return null;
    for (const after of behind) {
      const page = await this.#page(after);
      const older = page.find(isIt);
      if (older) return older;
    }
    return null;
  }

  async #page(after: string | undefined): Promise<Collection<string, Message>> {
    const known = this.#pages.get(after);
    if (known) return known;
    const page = await this.read({ ...(after ? { after } : {}), limit: PAGE_SIZE });
    this.#pages.set(after, page);
    return page;
  }
}
