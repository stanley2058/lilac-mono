import { z } from "zod";

export const WEB_SEARCH_TOPICS = ["general", "news", "finance"] as const;
export const WEB_SEARCH_DEPTHS = ["auto", "deep", "fast", "instant"] as const;
export const WEB_SEARCH_TIME_RANGES = ["day", "week", "month", "year", "d", "w", "m", "y"] as const;

function clampInt(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.min(max, Math.max(min, Math.trunc(value)));
}

export const webSearchInputSchema = z.object({
  query: z.string().describe("Web search query."),
  topic: z
    .enum(WEB_SEARCH_TOPICS)
    .optional()
    .default("general")
    .describe("Result vertical: 'general' (default), 'news', or 'finance'."),
  searchDepth: z
    .enum(WEB_SEARCH_DEPTHS)
    .optional()
    .default("auto")
    .describe(
      "Search tier: 'auto' (balanced default), 'deep' (higher coverage), 'fast' (lower latency), or 'instant' (minimum latency).",
    ),
  maxResults: z.coerce
    .number()
    .optional()
    .default(8)
    .transform((value) => clampInt(value, 1, 100))
    .describe("Maximum results to return (1-100, default: 8)."),
  timeRange: z
    .enum(WEB_SEARCH_TIME_RANGES)
    .optional()
    .describe(
      "Recency window from today by publish or update date: 'day'/'d', 'week'/'w', 'month'/'m', or 'year'/'y'.",
    ),
  startDate: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .optional()
    .describe("Earliest publish/update date (YYYY-MM-DD)."),
  endDate: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .optional()
    .describe("Latest publish/update date (YYYY-MM-DD)."),
});

export type WebSearchInput = z.infer<typeof webSearchInputSchema>;
export type WebSearchDepth = (typeof WEB_SEARCH_DEPTHS)[number];
export type WebSearchTimeRange = (typeof WEB_SEARCH_TIME_RANGES)[number];

export type WebSearchResult = {
  url: string;
  title: string;
  content: string;
  score: number | null;
};

export type WebSearchProviderId = "exa" | "firecrawl" | "tavily" | (string & {});

export interface WebSearchProvider {
  readonly id: WebSearchProviderId;

  isConfigured(): boolean;

  search(
    input: WebSearchInput,
    opts?: {
      signal?: AbortSignal;
    },
  ): Promise<readonly WebSearchResult[]>;
}
