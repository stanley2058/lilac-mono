import { FakeDiscord } from "../../e2e/harness/fake-discord";
import { withLane, type Finding, type Lane } from "./audit";
import type { StressOptions } from "./core";

/** Gives a case a Core of its own that is connected to a Discord with the channel `main`. */
export async function withDiscord(
  name: string,
  { config, env, ...options }: StressOptions,
  use: (lane: Lane, discord: FakeDiscord, findings: Finding[]) => Promise<void>,
): Promise<Finding[]> {
  const discord = new FakeDiscord(["main"]).start();
  try {
    return await withLane(
      name,
      {
        ...options,
        config: { ...config, surface: { discord: discord.coreConfig() } },
        env: { ...env, ...discord.coreEnv() },
      },
      async (lane, findings) => {
        await discord.identifiedClient();
        await use(lane, discord, findings);
      },
    );
  } finally {
    await discord.stop();
  }
}

/** Sends a message to the bot and waits for its answer. */
export async function askOnDiscord(
  discord: FakeDiscord,
  message: Omit<Parameters<FakeDiscord["userMessage"]>[0], "channelId" | "mentionBot">,
  answer: string,
  timeoutMs?: number,
) {
  const channelId = discord.channel("main");
  discord.userMessage({ ...message, channelId, mentionBot: true });
  return discord.waitFor(
    () =>
      discord
        .botMessages(channelId)
        .find(({ embeds, content }) => !embeds.length && content.includes(answer)),
    answer,
    timeoutMs,
  );
}
