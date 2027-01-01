import { FakeDiscord } from "../../e2e/harness/fake-discord";
import { withLane, type Finding, type Lane } from "./audit";
import type { StressOptions } from "./core";

type RestCall = { readonly method: string; readonly content: string };

/** Between Core and the REST API of Discord. The gateway has its own connection. */
class DiscordRest {
  private server = this.serve(0);
  private readonly port = this.server.port;
  /** Answers a call instead of Discord. `forward` lets the call have its effect. */
  fault: ((call: RestCall, forward: () => Promise<Response>) => Promise<Response>) | null = null;

  constructor(private readonly discord: FakeDiscord) {}

  get apiBase(): string {
    return `http://127.0.0.1:${this.port}/api`;
  }

  private serve(port: number | undefined) {
    return Bun.serve({
      hostname: "127.0.0.1",
      port,
      idleTimeout: 0,
      fetch: async (request) => {
        const { pathname, search } = new URL(request.url);
        const call = this.fault ? await restCall(request.clone()) : null;
        const forward = () => fetch(new Request(this.discord.url + pathname + search, request));
        return call && this.fault ? await this.fault(call, forward) : await forward();
      },
    });
  }

  async refuse(durationMs: number): Promise<void> {
    await this.server.stop(true);
    // test-wait-justification: an outage lasts for a time, not until an event
    await Bun.sleep(durationMs);
    this.server = this.serve(this.port);
  }

  async stop(): Promise<void> {
    await this.server.stop(true);
  }
}

async function restCall(request: Request): Promise<RestCall> {
  const isJson = request.headers.get("content-type")?.includes("json");
  const body = isJson ? ((await request.json()) as { content?: string }) : {};
  return { method: request.method, content: body.content ?? "" };
}

/** Gives a case a Core of its own that is connected to a Discord with these channels. */
export async function withDiscord(
  name: string,
  {
    config,
    env,
    channels = ["main"],
    router,
    previewsAtOnce = false,
    ...options
  }: StressOptions & {
    readonly channels?: readonly string[];
    readonly router?: { readonly defaultMode: "active" };
    /** A run shows its preview when it starts, and not only after a minute. */
    readonly previewsAtOnce?: boolean;
  },
  use: (
    lane: Lane,
    discord: FakeDiscord,
    findings: Finding[],
    rest: Pick<DiscordRest, "refuse" | "fault">,
  ) => Promise<void>,
): Promise<Finding[]> {
  const discord = new FakeDiscord(channels).start();
  const rest = new DiscordRest(discord);
  try {
    return await withLane(
      name,
      {
        ...options,
        config: {
          ...config,
          surface: {
            ...(router && { router }),
            discord: discord.coreConfig(previewsAtOnce ? { outputPreviewDelay: 0 } : {}),
          },
        },
        env: { ...env, ...discord.coreEnv(), DISCORD_API_BASE_URL: rest.apiBase },
      },
      async (lane, findings) => {
        await discord.identifiedClient();
        await use(lane, discord, findings, rest);
      },
    );
  } finally {
    await rest.stop();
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
