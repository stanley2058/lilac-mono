import type { BusMessageV2, CorePrimaryLineageV2 } from "@stanley2058/lilac-event-bus";
import type { CoreConfig } from "@stanley2058/lilac-utils";
import type { ModelMessage } from "ai";
import { TaggedError, type Result as ResultType } from "better-result";

export type DiscordContextReportSource = "rest" | "snapshot";

export type DiscordContextReport = {
  readonly text: string;
  readonly accentColor: number;
};

export type DiscordContextReportRequest = {
  readonly source: DiscordContextReportSource;
  readonly config: CoreConfig;
  readonly sessionId: string;
  readonly requestId?: string;
  readonly userId?: string;
  readonly parentChannelId?: string;
  readonly guildId?: string;
  readonly modelOverride?: string;
  readonly messages: readonly (ModelMessage | BusMessageV2)[];
  readonly corePrimaryLineage?: CorePrimaryLineageV2;
};

export type DiscordContextReportProvider = (
  request: DiscordContextReportRequest,
) => Promise<ResultType<DiscordContextReport, DiscordContextReportFailed>>;

export class DiscordContextReportFailed extends TaggedError("DiscordContextReportFailed")<{
  readonly stage: "model" | "tools";
  readonly cause?: unknown;
  readonly message: string;
}> {}

export function isDiscordContextTextCommand(text: string): boolean {
  return text.startsWith("!context");
}
