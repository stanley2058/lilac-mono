import { z } from "zod";

export const READ_ERROR_CODES = ["NOT_FOUND", "PERMISSION", "UNKNOWN"] as const;
export type ReadErrorCode = (typeof READ_ERROR_CODES)[number];

export const WRITE_ERROR_CODES = [
  "NOT_FOUND",
  "PERMISSION",
  "UNKNOWN",
  "FILE_EXISTS",
  "HASH_MISMATCH",
] as const;
export type WriteErrorCode = (typeof WRITE_ERROR_CODES)[number];

export const EDIT_ERROR_CODES = [
  "NOT_FOUND",
  "PERMISSION",
  "UNKNOWN",
  "NOT_READ",
  "HASH_MISMATCH",
  "INVALID_RANGE",
  "RANGE_MISMATCH",
  "NO_MATCHES",
  "TOO_MANY_MATCHES",
  "NOT_ENOUGH_MATCHES",
  "INVALID_REGEX",
  "INVALID_EDIT",
  "STALE_ANCHOR",
] as const;
export type EditErrorCode = (typeof EDIT_ERROR_CODES)[number];

const hashlineWarningSchema = z.object({
  code: z.literal("LINE_TOO_LONG_FOR_HASHLINE"),
  line: z.number(),
  maxLength: z.number(),
  actualLength: z.number(),
  message: z.string(),
});
export type HashlineWarning = z.infer<typeof hashlineWarningSchema>;

const readFileStartSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("offset"),
    /** 0-based Unicode character offset in the source, including newlines. */
    offset: z.number(),
  }),
  z.object({
    type: z.literal("line"),
    /** 1-based. */
    line: z.number(),
    /** 0-based Unicode character offset within the line. The default is 0. */
    column: z.number().optional(),
  }),
]);
export type ReadFileStart = z.infer<typeof readFileStartSchema>;

function failureSchema<const Codes extends readonly [string, ...string[]]>(codes: Codes) {
  return z.object({
    success: z.literal(false),
    resolvedPath: z.string(),
    error: z.object({ code: z.enum(codes), message: z.string() }),
  });
}

/** `currentHash` comes before the error, which is the order that the model has always seen. */
function failureWithHashSchema<const Codes extends readonly [string, ...string[]]>(codes: Codes) {
  return z.object({
    success: z.literal(false),
    resolvedPath: z.string(),
    currentHash: z.string().optional(),
    error: z.object({ code: z.enum(codes), message: z.string() }),
  });
}

const readFileSuccessBaseSchema = z.object({
  success: z.literal(true),
  resolvedPath: z.string(),
  fileHash: z.string(),
  startLine: z.number(),
  endLine: z.number(),
  totalLines: z.number(),
  hasMoreLines: z.boolean(),
  truncatedByChars: z.boolean(),
  nextStart: readFileStartSchema.optional(),
  warnings: z.array(hashlineWarningSchema).optional(),
  degradedFromHashline: z.boolean().optional(),
});
export type ReadFileSuccessBase = z.infer<typeof readFileSuccessBaseSchema>;

export const readFileSuccessSchema = z.discriminatedUnion("format", [
  readFileSuccessBaseSchema.extend({ format: z.literal("raw"), content: z.string() }),
  readFileSuccessBaseSchema.extend({ format: z.literal("numbered"), numberedContent: z.string() }),
  readFileSuccessBaseSchema.extend({ format: z.literal("hashline"), hashlineContent: z.string() }),
]);

export const readFileResultSchema = z.union([
  readFileSuccessSchema,
  failureSchema(READ_ERROR_CODES),
]);
export type ReadFileResult = z.infer<typeof readFileResultSchema>;

export const readFileBytesResultSchema = z.discriminatedUnion("success", [
  z.object({
    success: z.literal(true),
    resolvedPath: z.string(),
    fileHash: z.string(),
    bytesLength: z.number(),
    totalBytes: z.number().optional(),
  }),
  failureSchema([...READ_ERROR_CODES, "MEDIA_TOO_LARGE"]),
]);
type ReadFileBytesDetails = z.infer<typeof readFileBytesResultSchema>;
export type ReadFileBytesResult =
  | (Extract<ReadFileBytesDetails, { success: true }> & { bytes: Buffer })
  | Extract<ReadFileBytesDetails, { success: false }>;

export const writeFileResultSchema = z.discriminatedUnion("success", [
  z.object({
    success: z.literal(true),
    resolvedPath: z.string(),
    created: z.boolean(),
    overwritten: z.boolean(),
    fileHash: z.string(),
  }),
  failureWithHashSchema(WRITE_ERROR_CODES),
]);
export type WriteFileResult = z.infer<typeof writeFileResultSchema>;

export const editFileResultSchema = z.discriminatedUnion("success", [
  z.object({
    success: z.literal(true),
    resolvedPath: z.string(),
    oldHash: z.string(),
    newHash: z.string(),
    changesMade: z.boolean(),
    replacementsMade: z.number(),
  }),
  failureWithHashSchema(EDIT_ERROR_CODES),
]);
export type EditFileResult = z.infer<typeof editFileResultSchema>;
/** Before a regex edit, the runner asks for its matches in the text that comes with the reply. */
export const editFileStepSchema = z.union([
  editFileResultSchema,
  z.object({ searchForEdit: z.number() }),
]);

/** What the runner answers about one file. It leaves out the real path when it could not use the file. */
export function fileReplySchema<Result extends z.ZodType>(result: Result) {
  return z.object({ result, realPath: z.string().optional() });
}

export const SEARCH_MODES = ["default", "detailed"] as const;
export type SearchMode = (typeof SEARCH_MODES)[number];
export const GREP_MODES = ["default", "detailed", "hashline"] as const;
export type GrepMode = (typeof GREP_MODES)[number];

const globEntrySchema = z.object({
  path: z.string(),
  type: z.enum([
    "symlink",
    "file",
    "directory",
    "socket",
    "block_device",
    "character_device",
    "fifo",
    "unknown",
  ]),
  size: z.number(),
});
export type GlobEntry = z.infer<typeof globEntrySchema>;

export const globResultSchema = z.discriminatedUnion("mode", [
  z.object({
    mode: z.literal("default"),
    truncated: z.boolean(),
    paths: z.array(z.string()),
    error: z.string().optional(),
  }),
  z.object({
    mode: z.literal("detailed"),
    truncated: z.boolean(),
    entries: z.array(globEntrySchema),
    error: z.string().optional(),
  }),
]);
export type GlobResult = z.infer<typeof globResultSchema>;

const grepMatchSchema = z.object({
  file: z.string(),
  line: z.number(),
  column: z.number(),
  text: z.string(),
  submatches: z
    .array(z.object({ match: z.string(), start: z.number(), end: z.number() }))
    .optional(),
});
export type GrepMatch = z.infer<typeof grepMatchSchema>;

const degradedSearchShape = {
  error: z.string().optional(),
  warnings: z.array(hashlineWarningSchema).optional(),
  degradedFromHashline: z.boolean().optional(),
};

const grepResultSchema = z.discriminatedUnion("mode", [
  z.object({
    mode: z.literal("default"),
    truncated: z.boolean(),
    results: z.array(z.object({ file: z.string(), line: z.number(), text: z.string() })),
    ...degradedSearchShape,
  }),
  z.object({
    mode: z.literal("detailed"),
    truncated: z.boolean(),
    results: z.array(grepMatchSchema),
    ...degradedSearchShape,
  }),
  z.object({
    mode: z.literal("hashline"),
    truncated: z.boolean(),
    results: z.array(
      z.object({
        file: z.string(),
        resolvedPath: z.string(),
        fileHash: z.string(),
        line: z.number(),
        text: z.string(),
      }),
    ),
    ...degradedSearchShape,
  }),
]);
export type GrepResult = z.infer<typeof grepResultSchema>;

/** `fileHashes` has the version of each file whose lines were found, by real path. */
export const grepReplySchema = z.object({
  result: grepResultSchema,
  fileHashes: z.record(z.string(), z.string()),
});

export const grepTextResultSchema = z.object({
  matches: z.array(grepMatchSchema),
  truncated: z.boolean(),
});
export type GrepTextResult = z.infer<typeof grepTextResultSchema>;
