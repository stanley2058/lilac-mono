import { readdir } from "node:fs/promises";
import path from "node:path";
import Ajv2020, { type ValidateFunction } from "ajv/dist/2020";
import { isRecord } from "@stanley2058/lilac-utils/runtime-utils";
import { aliasesPath, baselineDirectory } from "../../scripts/generate-client-protocol-compat";

/**
 * Payloads that released clients decode with their strict Zod schemas: the bootstrap reply (web
 * and TUI) and IndexedDB cache rows, which also hold every display part. Other RPC results reach
 * clients without validation, so a server may add fields to them but not drop or retype fields.
 */
const STRICTLY_DECODED = new Set(["bootstrap", "bootstrapReplySchema", "cachePatch", "cacheRow"]);

export type CompatValidator = { strict: ValidateFunction; lenient: ValidateFunction };

function allowAdditions(schema: unknown): unknown {
  if (Array.isArray(schema)) return schema.map(allowAdditions);
  if (!schema || typeof schema !== "object") return schema;
  const copy: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(schema)) {
    if ((key === "additionalProperties" || key === "unevaluatedProperties") && value === false)
      continue;
    copy[key] = allowAdditions(value);
  }
  return copy;
}

const SUBSCHEMA_KEYWORDS = [
  "items",
  "additionalProperties",
  "unevaluatedProperties",
  "propertyNames",
  "not",
];
const SUBSCHEMA_LIST_KEYWORDS = ["anyOf", "oneOf", "allOf", "prefixItems"];
// A schema that refers to a position or scope in its own document has to stay whole.
const DOCUMENT_SCOPED = /"\$(?:ref|defs|id|anchor|dynamicRef|dynamicAnchor)":|"definitions":/u;

/**
 * Compiles each distinct subschema once. The snapshots are self-contained, so the same display
 * parts appear in dozens of them, and compiling every copy took seconds. Every composite subschema
 * becomes a `$ref` to its single compiled function, which reports the same errors and paths.
 */
function createSharedCompiler() {
  const ajv = new Ajv2020({
    allErrors: true,
    strict: false,
    inlineRefs: false,
    // Most of these functions run a few times at most, so optimizing their code costs more than it saves.
    code: { optimize: false },
    // The caller validates each whole snapshot before it is split.
    validateSchema: false,
  });
  ajv.addFormat("uri", (value: string) => URL.canParse(value));
  const ids = new Map<string, string>();

  function intern(schema: object): string {
    const key = JSON.stringify(schema);
    const existing = ids.get(key);
    if (existing) return existing;
    const id = `shared-${ids.size}`;
    ids.set(key, id);
    ajv.addSchema(schema, id);
    return id;
  }

  function share(schema: unknown): unknown {
    if (!isRecord(schema)) return schema;
    const split = splitSubschemas(schema);
    return split ? { $ref: intern(split) } : schema;
  }

  /** Returns undefined when the schema has no subschemas. */
  function splitSubschemas(schema: Record<string, unknown>): object | undefined {
    const copy = { ...schema };
    let composite = false;
    if (isRecord(schema.properties)) {
      composite = true;
      copy.properties = Object.fromEntries(
        Object.entries(schema.properties).map(([name, child]) => [name, share(child)]),
      );
    }
    for (const keyword of SUBSCHEMA_KEYWORDS) {
      if (!isRecord(schema[keyword])) continue;
      composite = true;
      copy[keyword] = share(schema[keyword]);
    }
    for (const keyword of SUBSCHEMA_LIST_KEYWORDS) {
      const children = schema[keyword];
      if (!Array.isArray(children)) continue;
      composite = true;
      copy[keyword] = children.map(share);
    }
    return composite ? copy : undefined;
  }

  function compile(schema: Record<string, unknown>): ValidateFunction {
    const whole = DOCUMENT_SCOPED.test(JSON.stringify(schema));
    const id = intern(whole ? schema : (splitSubschemas(schema) ?? schema));
    const validate = ajv.getSchema(id);
    if (!validate) throw new Error(`Schema did not compile: ${id}`);
    return validate as ValidateFunction;
  }

  return { ajv, compile };
}

export async function loadCompatValidators(): Promise<Map<string, CompatValidator>> {
  const { ajv, compile } = createSharedCompiler();
  const validators = new Map<string, CompatValidator>();
  for (const file of (await readdir(baselineDirectory)).sort()) {
    if (!file.endsWith(".schema.json")) continue;
    const name = file.replace(/\.schema\.json$/u, "");
    const schema = await Bun.file(path.join(baselineDirectory, file)).json();
    if (!ajv.validateSchema(schema)) throw new Error(`${file}: ${ajv.errorsText()}`);
    // Only whole documents name their dialect. Without it they share nested copies of themselves.
    const { $schema: _dialect, ...root } = schema;
    validators.set(name, {
      strict: compile(root),
      lenient: compile(allowAdditions(root) as Record<string, unknown>),
    });
  }
  const aliases: Record<string, string> = await Bun.file(aliasesPath).json();
  for (const [name, stored] of Object.entries(aliases)) {
    if (validators.has(name)) throw new Error(`Alias shadows a stored schema: ${name}`);
    if (Object.hasOwn(aliases, stored))
      throw new Error(`Alias must reference a stored schema: ${name}`);
    const validator = validators.get(stored);
    if (!validator) throw new Error(`Missing previous-release schema: ${stored}`);
    validators.set(name, validator);
  }
  for (const required of [
    "bootstrap",
    "streams.watch",
    "threads.sync",
    "cachePatch",
    "cacheRow",
    "questions.pending",
    "subagents.read",
    "workflows.get",
    "config.readDeployment",
  ]) {
    if (!validators.has(required)) throw new Error(`Missing previous-release schema: ${required}`);
  }
  return validators;
}

export function assertCompatible(
  validators: Map<string, CompatValidator>,
  kind: string,
  payload: unknown,
): void {
  const validator = validators.get(kind);
  if (!validator) throw new Error(`Missing previous-release schema for ${kind}`);
  const validate = STRICTLY_DECODED.has(kind) ? validator.strict : validator.lenient;
  if (validate(payload)) return;
  const errors = validate.errors
    ?.map(
      (error) => `${error.instancePath || "/"}: ${error.message} ${JSON.stringify(error.params)}`,
    )
    .join("\n");
  throw new Error(
    `Client compatibility failure (${kind}):\n${errors}\nMake the change backward compatible, or bump the protocol/projection version, record a MIGRATIONS.md entry, and refresh the snapshot.`,
  );
}
