import path from "node:path";
import type { Result } from "better-result";
import { z } from "zod";
import {
  coreConfigInputSchemaV1,
  decodeCoreConfigV1,
  migrateWebConfigValue,
  migrateWebExtractConfigValue,
  webExtractProviderSchema,
} from "@stanley2058/lilac-utils/core-config/v1";
import {
  coreConfigInputSchemaV2,
  decodeCoreConfigV2,
} from "@stanley2058/lilac-utils/core-config/v2";
import {
  coreConfigInputSchemaV3,
  decodeCoreConfigV3,
} from "@stanley2058/lilac-utils/core-config/v3";
import { preprocessByteSize, preprocessDurationMs } from "@stanley2058/lilac-utils/friendly-units";
import type { ConfigValue } from "@stanley2058/lilac-utils/config-document";
import {
  CONFIG_UI_KEY,
  decodeConfigSchema,
  enumerateConfigFields,
  versionSchemaNode,
} from "@stanley2058/lilac-utils/config-schema";
import { CURRENT_CORE_CONFIG_VERSION } from "@stanley2058/lilac-utils/core-config/v3";
import { mcpConfigInputSchemaV1 } from "@stanley2058/lilac-mcp/config";

const unsupportedPreprocessors: string[] = [];

function applyFriendlyUnitSchema(
  output: z.core.$ZodType,
  units: string,
  kind: "bytes" | "duration",
  jsonSchema: z.core.JSONSchema.JSONSchema,
): void {
  const numeric = toEditorSchema(output);
  delete numeric.$schema;
  delete jsonSchema.type;
  delete jsonSchema.exclusiveMinimum;
  delete jsonSchema.maximum;
  Object.assign(jsonSchema, {
    anyOf: [numeric, { type: "string", pattern: `^(0|[1-9][0-9]*)(\\.[0-9]+)?(${units})$` }],
    [CONFIG_UI_KEY]: { kind },
  });
}

function applyPreprocessorSchema(
  def: z.core.$ZodPipeDef,
  jsonSchema: z.core.JSONSchema.JSONSchema,
): void {
  const transform = (def.in as z.core.$ZodTransform)._zod.def.transform;
  if (transform === preprocessByteSize || transform === preprocessDurationMs) {
    applyFriendlyUnitSchema(
      def.out,
      transform === preprocessByteSize ? "B|KB|MB|GB|KiB|MiB|GiB" : "ms|s|m|h|d|w|mo",
      transform === preprocessByteSize ? "bytes" : "duration",
      jsonSchema,
    );
    return;
  }
  if (transform !== migrateWebConfigValue && transform !== migrateWebExtractConfigValue) {
    unsupportedPreprocessors.push("Config input preprocessor needs an editor schema");
    return;
  }
  const output = toEditorSchema(def.out);
  delete output.$schema;
  Object.assign(jsonSchema, output);
  if (transform === migrateWebConfigValue && jsonSchema.properties?.extract) {
    // The parsed settings hold only `extract`, so its legacy alias has no default.
    jsonSchema.properties.search = Object.assign({}, jsonSchema.properties.extract, {
      default: undefined,
    });
  }
  if (transform === migrateWebExtractConfigValue && jsonSchema.properties) {
    jsonSchema.properties.provider = toEditorSchema(webExtractProviderSchema);
  }
}

/** The settings form reads one item schema per list, not one per position. */
function applyUniformTupleSchema(
  def: z.core.$ZodTupleDef,
  jsonSchema: z.core.JSONSchema.BaseSchema,
): void {
  const items = toEditorSchema(def.items[0]!);
  delete items.$schema;
  Object.assign(jsonSchema, { items, minItems: def.items.length, maxItems: def.items.length });
}

/**
 * Zod writes an object default as the raw prefault, such as `{}`. Editors show the parsed settings
 * that it stands for, without the fields that a version removed.
 */
function applyParsedDefaults(node: z.core.JSONSchema.BaseSchema, value: ConfigValue): ConfigValue {
  const properties = node.properties;
  if (!properties || typeof value !== "object" || value === null || Array.isArray(value))
    return value;
  const defaults = Object.fromEntries(
    Object.entries(value).flatMap(([key, child]) => {
      const property = properties[key];
      if (typeof property !== "object" || property.not) return [];
      return [[key, applyParsedDefaults(property, child)] as const];
    }),
  );
  if ("default" in node) Object.assign(node, { default: defaults });
  return defaults;
}

function applyVersionDefaults(
  version: z.core.JSONSchema._JSONSchema | undefined,
  defaults: Result<object, Error>,
): void {
  if (defaults.isErr()) {
    unsupportedPreprocessors.push(defaults.error.message);
    return;
  }
  if (typeof version !== "object") return;
  applyParsedDefaults(version, JSON.parse(JSON.stringify(defaults.value)));
}

function toEditorSchema(schema: z.core.$ZodType): z.core.JSONSchema.JSONSchema {
  return z.toJSONSchema(schema, {
    target: "draft-7",
    io: "input",
    override: ({ zodSchema, jsonSchema }) => {
      if (jsonSchema.description) {
        Object.assign(jsonSchema, { markdownDescription: jsonSchema.description });
      }
      const def = (zodSchema as z.core.$ZodTypes)._zod.def;
      if (def.type === "pipe" && def.in._zod.def.type === "transform") {
        applyPreprocessorSchema(def, jsonSchema);
        return;
      }
      if (def.type === "tuple" && new Set(def.items).size === 1) {
        applyUniformTupleSchema(def, jsonSchema);
      }
      if (def.type === "object" && !def.catchall) jsonSchema.additionalProperties = false;
      // An omitted version dispatches to V1 at runtime.
      if (zodSchema === coreConfigInputSchemaV2 || zodSchema === coreConfigInputSchemaV3) {
        jsonSchema.required = [...new Set([...(jsonSchema.required ?? []), "configVersion"])];
      }
    },
  });
}

function fieldPatterns(schema: z.core.JSONSchema.JSONSchema, version?: number): string[] {
  return decodeConfigSchema(schema).match({
    ok: (decoded) =>
      enumerateConfigFields(decoded, versionSchemaNode(decoded, version)).map(
        (field) => field.pattern,
      ),
    err: (error) => {
      unsupportedPreprocessors.push(error.message);
      return [];
    },
  });
}

function fieldPatternsModule(core: readonly string[], mcp: readonly string[]): string {
  return [
    "// Generated by apps/core/scripts/generate-config-schemas.ts. Do not edit.",
    `export const CORE_CONFIG_FIELD_PATTERNS = ${JSON.stringify(core)} as const;`,
    "export type CoreConfigFieldPattern = (typeof CORE_CONFIG_FIELD_PATTERNS)[number];",
    `export const MCP_CONFIG_FIELD_PATTERNS = ${JSON.stringify(mcp)} as const;`,
    "export type McpConfigFieldPattern = (typeof MCP_CONFIG_FIELD_PATTERNS)[number];",
    "",
  ].join("\n");
}

async function generateConfigSchemas(): Promise<void> {
  const core = toEditorSchema(
    z.union([coreConfigInputSchemaV1, coreConfigInputSchemaV2, coreConfigInputSchemaV3]),
  );
  applyVersionDefaults(core.anyOf?.[0], decodeCoreConfigV1({}));
  applyVersionDefaults(core.anyOf?.[1], decodeCoreConfigV2({}));
  applyVersionDefaults(core.anyOf?.[2], decodeCoreConfigV3({}));
  core.title = "Lilac Core configuration";
  const mcp = toEditorSchema(mcpConfigInputSchemaV1);
  mcp.title = "Lilac MCP configuration";
  const fields = fieldPatternsModule(
    fieldPatterns(core, CURRENT_CORE_CONFIG_VERSION),
    fieldPatterns(mcp),
  );
  if (unsupportedPreprocessors.length > 0) {
    console.error(unsupportedPreprocessors.join("\n"));
    process.exitCode = 1;
    return;
  }
  const outputs = {
    "core-config.schema.json": JSON.stringify(core),
    "mcp-config.schema.json": JSON.stringify(mcp),
    "config-fields.ts": fields,
  };
  for (const [name, source] of Object.entries(outputs)) {
    const outputPath = path.join(import.meta.dir, "../src/generated/config-schemas", name);
    const formatted = Bun.spawnSync(["bunx", "oxfmt", "--stdin-filepath", outputPath], {
      stdin: Buffer.from(source),
      stdout: "pipe",
      stderr: "pipe",
    });
    if (!formatted.success) {
      console.error(formatted.stderr.toString());
      process.exitCode = 1;
      return;
    }
    const content = formatted.stdout.toString();
    if (process.argv.includes("--check")) {
      const file = Bun.file(outputPath);
      if (!(await file.exists()) || (await file.text()) !== content) {
        console.error(`${name} is stale. Run bun run codegen:config-schemas.`);
        process.exitCode = 1;
      }
      continue;
    }
    await Bun.write(outputPath, content);
  }
}

await generateConfigSchemas();
