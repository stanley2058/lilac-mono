import { type Client, GatewayCloseCodes, SimpleShardingStrategy } from "discord.js";
import { Result, TaggedError } from "better-result";

import { captureError } from "@stanley2058/lilac-utils/error-capture";

class DiscordGatewayRefused extends TaggedError("DiscordGatewayRefused")<{
  readonly message: string;
}> {}

/**
 * The base strategy fails the login on the first socket error, although its shard keeps
 * reconnecting. discord.js then destroys the client, which leaves that reconnect loop running with
 * no way to stop it. This strategy waits for the loop to connect or for Discord to refuse it.
 *
 * A destroyed shard that pauses before its next attempt also connects again, and takes messages that nobody handles
 * any more. Every attempt asks for the session first, so it gets no answer once the signal is aborted.
 */
export class DiscordGatewayStrategy extends SimpleShardingStrategy {
  readonly #client: Client;
  readonly #signal: AbortSignal;

  constructor(
    manager: ConstructorParameters<typeof SimpleShardingStrategy>[0],
    client: Client,
    signal: AbortSignal,
  ) {
    super(manager);
    this.#client = client;
    this.#signal = signal;
    const { retrieveSessionInfo } = manager.options;
    manager.options.retrieveSessionInfo = (shardId) =>
      signal.aborted ? Promise.withResolvers<null>().promise : retrieveSessionInfo(shardId);
  }

  override async connect(): Promise<void> {
    this.#signal.throwIfAborted();
    const connected = Promise.withResolvers<void>();
    const onPacket = (packet: { readonly t?: string | null }) => {
      if (packet.t === "READY") connected.resolve();
    };
    const onRefused = ({ code }: { readonly code: number }) => {
      connected.reject(
        new DiscordGatewayRefused({
          message: `Discord refused the gateway connection: ${GatewayCloseCodes[code] ?? code}`,
        }),
      );
    };
    this.#client.on("raw", onPacket);
    this.#client.on("shardDisconnect", onRefused);

    void Result.tryPromise({ try: () => super.connect(), catch: captureError });
    await connected.promise.finally(() => {
      this.#client.off("raw", onPacket);
      this.#client.off("shardDisconnect", onRefused);
    });
  }
}
