import { z } from "zod";

export const LEVEL1_TOOL_NAMES = [
  "bash",
  "read",
  "read_video",
  "glob",
  "grep",
  "fuzzy_search",
  "edit",
  "patch",
  "model_catalog",
  "subagent_delegate",
] as const;

export type Level1ToolName = (typeof LEVEL1_TOOL_NAMES)[number];

export const bashInputSchema = z.object({
  command: z.string(),
  cwd: z.string().optional().describe("Working dir (~ or '<host>:<path>')."),
  timeoutMs: z
    .number()
    .nonnegative()
    .optional()
    .describe("Wall-clock limit in ms (capped at 180000 in restricted mode)."),
  stdinMode: z
    .enum(["error", "eof"])
    .optional()
    .describe("Local stdin: 'error' (default, EBADF) or 'eof'. Ignored on SSH (always empty)."),
  dangerouslyAllow: z.boolean().optional().describe("Bypass Bash safety and path guardrails."),
});

export type BashInput = z.infer<typeof bashInputSchema>;

const pathSchema = z.string().describe("File path (relative to cwd/tool root, or absolute).");

const readStartSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("offset"), offset: z.number().int().nonnegative() }),
  z.object({
    type: z.literal("line"),
    line: z.number().int().positive(),
    column: z.number().int().nonnegative().optional(),
  }),
]);

export function createReadFileInputSchema(options?: { hashlineEnabled?: boolean }) {
  const hashlineEnabled = options?.hashlineEnabled === true;
  return z.object({
    path: pathSchema.describe("File path or resource:// URI."),
    cwd: z.string().optional().describe("Base dir (~ or '<host>:<path>')."),
    start: readStartSchema
      .optional()
      .describe("Text start: 0-based char offset or 1-based line (0-based column)."),
    maxLines: z.number().int().positive().optional().describe("Text max lines (default 2000)."),
    maxCharacters: z
      .number()
      .int()
      .positive()
      .max(40 * 1024)
      .optional()
      .describe("Text max chars (default 10000)."),
    format: (hashlineEnabled
      ? z.enum(["raw", "numbered", "hashline"])
      : z.enum(["raw", "numbered"])
    )
      .optional()
      .describe(
        hashlineEnabled
          ? "Text format: default 'raw'; 'hashline' gives edit anchors; 'numbered' is display-only."
          : "Text format: default 'raw'; 'numbered' is display-only.",
      ),
    dangerouslyAllow: z.boolean().optional().describe("Bypass denylist."),
  });
}

export const readFileInputSchema = createReadFileInputSchema();

export const readVideoInputSchema = z.object({
  path: z
    .string()
    .min(1)
    .describe("Local path or retained resource://r1_... URI (no SSH or resource://t1_...)."),
  start: z.number().nonnegative().optional().describe("Inclusive start in seconds (default 0)."),
  end: z.number().positive().optional().describe("Exclusive end in seconds (default duration)."),
  fps: z
    .number()
    .positive()
    .optional()
    .describe("Frames/sec (default 1; fractional for overviews)."),
  resolution: z
    .number()
    .int()
    .positive()
    .max(2048)
    .optional()
    .describe("Frame short side in px (default 512)."),
  modalities: z
    .array(z.enum(["frames", "audio"]))
    .optional()
    .describe("Defaults to available; [] for metadata only."),
});

export type ReadVideoInput = z.infer<typeof readVideoInputSchema>;

export const globInputSchema = z.object({
  patterns: z.array(z.string().min(1)).min(1).max(100).describe("Glob patterns ('!' negates)."),
  cwd: z.string().optional().describe("Base dir (~ or '<host>:<path>')."),
  maxEntries: z.number().int().positive().max(10_000).optional().describe("Default 100."),
  mode: z
    .enum(["default", "detailed"])
    .optional()
    .describe("'default' (paths only) or 'detailed' (adds type/size)."),
  dangerouslyAllow: z.boolean().optional().describe("Bypass denylist."),
});

export const fuzzySearchInputSchema = z.object({
  query: z.string().min(1),
  cwd: z.string().optional().describe("Base dir (~ or '<host>:<path>')."),
  maxResults: z.number().int().positive().max(10_000).optional().describe("Default 50."),
  dangerouslyAllow: z.boolean().optional().describe("Bypass denylist."),
});

export function createGrepInputSchema(hashlineEnabled = false) {
  return z.strictObject({
    pattern: z.string().min(1).describe("Literal by default unless regex=true."),
    path: z
      .string()
      .optional()
      .describe("File, dir, '<host>:<path>', or resource:// URI (~ supported; default tool root)."),
    regex: z.boolean().optional(),
    maxResults: z.number().int().positive().max(10_000).optional().describe("Default 100."),
    fileExtensions: z
      .array(z.string().min(1))
      .max(100)
      .optional()
      .describe('Without dots, e.g. ["ts", "tsx"].'),
    mode: (hashlineEnabled
      ? z.enum(["default", "detailed", "hashline"])
      : z.enum(["default", "detailed"])
    )
      .optional()
      .describe(
        hashlineEnabled
          ? "'default', 'hashline' (editable UTF-8 filesystem files only; edit anchors), or 'detailed' (columns/submatches)."
          : "'default' or 'detailed' (columns/submatches).",
      ),
    dangerouslyAllow: z.boolean().optional().describe("Bypass denylist."),
  });
}

export const grepInputSchema = createGrepInputSchema();

const expectedMatchesSchema = z.union([z.literal("any"), z.number().int().positive()]);

const hashlineEditSchema = z.discriminatedUnion("op", [
  z.object({
    op: z.literal("replace"),
    pos: z.string().min(1).describe("Start anchor."),
    end: z.string().min(1).optional().describe("End anchor for multi-line replace."),
    lines: z
      .union([z.string(), z.array(z.string()), z.null()])
      .optional()
      .describe("Lines array; null/[] deletes."),
  }),
  z.object({
    op: z.literal("append"),
    pos: z.string().min(1).describe("Anchor to insert after."),
    lines: z.union([z.string(), z.array(z.string()), z.null()]).optional(),
  }),
  z.object({
    op: z.literal("prepend"),
    pos: z.string().min(1).describe("Anchor to insert before."),
    lines: z.union([z.string(), z.array(z.string()), z.null()]).optional(),
  }),
]);

const hashlineEditFileInputSchema = z.object({
  path: pathSchema,
  cwd: z.string().optional().describe("Base dir (~ or '<host>:<path>')."),
  edits: z.array(hashlineEditSchema).min(1).describe("Batch all edits for this file."),
  expectedHash: z.string().optional().describe("Read hash; else requires prior read."),
  dangerouslyAllow: z.boolean().optional().describe("Bypass denylist."),
});

const legacyEditFileInputSchema = z.object({
  path: pathSchema,
  cwd: z.string().optional().describe("Base dir (~ or '<host>:<path>')."),
  oldText: z.string().min(1).describe("Must match uniquely by default."),
  newText: z.string(),
  matching: z
    .enum(["exact", "regex"])
    .optional()
    .describe("Default 'exact'; 'regex' uses JS gm and String.replace tokens."),
  replaceAll: z.boolean().optional().describe("Default false."),
  expectedMatches: expectedMatchesSchema
    .optional()
    .describe("Default 1, or 'any' with replaceAll."),
  expectedHash: z.string().optional().describe("Optimistic concurrency hash from read."),
  dangerouslyAllow: z.boolean().optional().describe("Bypass denylist."),
});

export function createEditFileInputSchema(
  hashlineEnabled: true,
): typeof hashlineEditFileInputSchema;
export function createEditFileInputSchema(
  hashlineEnabled?: false,
): typeof legacyEditFileInputSchema;
export function createEditFileInputSchema(
  hashlineEnabled: boolean,
): typeof hashlineEditFileInputSchema | typeof legacyEditFileInputSchema;
export function createEditFileInputSchema(hashlineEnabled = false) {
  return hashlineEnabled ? hashlineEditFileInputSchema : legacyEditFileInputSchema;
}

export const editFileInputSchema = legacyEditFileInputSchema;

export const applyPatchInputSchema = z.object({
  patchText: z.string().describe("'*** Begin Patch' ... '*** End Patch' text."),
  cwd: z.string().optional().describe("Base dir (~ or '<host>:<path>')."),
  dangerouslyAllow: z.boolean().optional().describe("Bypass denylist."),
});

export const subagentProfileSchema = z.string().min(1).max(32);
export const subagentModeSchema = z.enum(["deferred", "sync"]);
export const subagentSessionNameSchema = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/u, "sessionName must be a short slug");

export const subagentDelegateBaseInputSchema = z.object({
  title: z.string().trim().min(1).max(80).optional().describe("Short display title."),
  task: z.string().min(1).describe("Self-contained objective and context."),
  mode: subagentModeSchema
    .default("deferred")
    .describe("'deferred' (parallel) or 'sync' (blocking)."),
});

export const subagentTerminalStatusSchema = z.enum(["resolved", "failed", "cancelled", "timeout"]);

export const subagentDelegateOutputSchema = z.discriminatedUnion("mode", [
  z.object({
    ok: z.literal(true),
    mode: z.literal("deferred"),
    status: z.literal("accepted"),
    workflowRunId: z.string().min(1),
    permissions: subagentProfileSchema,
    sessionName: subagentSessionNameSchema,
  }),
  z.object({
    ok: z.boolean(),
    mode: z.literal("sync"),
    status: subagentTerminalStatusSchema,
    workflowRunId: z.string().min(1),
    permissions: subagentProfileSchema,
    sessionName: subagentSessionNameSchema,
    finalText: z.string(),
    detail: z.string().optional(),
  }),
]);

export type ReadFileInput = z.infer<typeof readFileInputSchema>;
export type GlobInput = z.infer<typeof globInputSchema>;
export type GrepInput = z.infer<typeof grepInputSchema>;
export type FuzzySearchInput = z.infer<typeof fuzzySearchInputSchema>;
export type EditFileInput = z.infer<typeof editFileInputSchema>;
export type ApplyPatchInput = z.infer<typeof applyPatchInputSchema>;
export type SubagentDelegateOutput = z.output<typeof subagentDelegateOutputSchema>;
export type SubagentProfile = z.infer<typeof subagentProfileSchema>;
export type SubagentMode = z.infer<typeof subagentModeSchema>;
