import { tool } from "ai";
import { z } from "zod";
import {
  subagentDelegateBaseInputSchema,
  subagentDelegateOutputSchema,
  type SubagentDelegateOutput,
  type SubagentMode,
  type SubagentProfile,
} from "@stanley2058/lilac-coding-tools/schemas";
import {
  modelSelectionProvider,
  parseAgentProviderOptions,
  projectModelCatalog,
  createLogger,
  formatTaggedErrorForLog,
  isPermissionProfileWithin,
  opaqueErrorMessage,
  MODEL_REASONING_EFFORTS,
  resolveSubagentPermissionProfile,
  type CoreConfig,
  type JSONObject,
  type ModelReasoningEffort,
  type ResolvedSubagentPermissionProfile,
  type SubagentPermissionProfileConfig,
} from "@stanley2058/lilac-utils";
import { Result, TaggedError, type Result as ResultType } from "better-result";

import {
  captureRuntimeError,
  projectCapturedRuntimeError,
} from "@stanley2058/lilac-utils/runtime-error-format";
import { getBuiltinSurfaceProtocol } from "@stanley2058/lilac-surface-contracts/builtin-surface-protocols";
import {
  buildSubagentDelegationRegistration,
  type SubagentDelegationHandle,
  type SubagentDelegationRegistration,
  type SubagentRequestContext,
} from "@stanley2058/lilac-workflow/subagent-delegation";
import { normalizeToolDisplay, truncateEnd } from "@stanley2058/lilac-workflow/subagent-display";
import {
  adaptToolResultToHost,
  preserveToolPanic,
} from "@stanley2058/lilac-utils/tool-result-adapters";

const modelReasoningEffortSchema = z.enum(MODEL_REASONING_EFFORTS);

type AgentSelectableModelPreset = {
  model: string;
  reasoning?: ModelReasoningEffort;
  comment?: string;
  agentCanSelect?: boolean;
};

type SubagentDelegateInput = z.input<typeof subagentDelegateBaseInputSchema> & {
  model?: string;
  reasoning?: ModelReasoningEffort;
  options?: JSONObject;
  permissions?: string;
};

type ParsedSubagentDelegateInput = z.output<typeof subagentDelegateBaseInputSchema> & {
  model?: string;
  reasoning?: ModelReasoningEffort;
  options?: JSONObject;
  permissions?: string;
};

export const MODEL_PROVIDER_OPTIONS_DESCRIPTION =
  'Optional provider options for the selected model, as JSON. Examples: { "speed": "fast" } on Anthropic models, { "serviceTier": "priority" } on OpenAI models, { "settings": { "fastMode": true } } on claude-code models. Look up a model with model_catalog to see the options it accepts; check the provider\'s documentation when an option is unclear.';

/**
 * Each value is checked against the selected provider's option schema; a recursive JSON schema here
 * would trip some tool APIs.
 */
export const modelProviderOptionsInputSchema = z
  .record(z.string(), z.unknown())
  .transform((value) => value as JSONObject);

function isSelectableModelPreset(entry: readonly [string, AgentSelectableModelPreset]): boolean {
  const [alias, preset] = entry;
  return preset.agentCanSelect === true && !alias.includes("/") && /^[^/]+\/.+/u.test(preset.model);
}

function describePermissionProfile(
  name: string,
  profile: Readonly<SubagentPermissionProfileConfig>,
): string {
  const bash = profile.execution === false ? "no bash" : `${profile.execution} bash`;
  return [
    `- ${name}:`,
    profile.workspaceWrites ? "workspace writes," : "no workspace writes,",
    profile.network ? "network," : "no network,",
    `${bash},`,
    profile.delegation ? "can delegate" : "cannot delegate",
  ].join(" ");
}

function createSubagentDelegateInputSchema(params: {
  selectableModels: ReadonlyArray<readonly [string, AgentSelectableModelPreset]>;
  permissionProfiles: ReadonlyArray<ResolvedSubagentPermissionProfile>;
  defaultPermissionProfile: string;
  catalogSelection?: boolean;
}): z.ZodType<ParsedSubagentDelegateInput> {
  const { selectableModels, permissionProfiles } = params;
  const documentedModels = selectableModels.slice(0, 5).map(([alias, preset]) => {
    const detail = preset.comment?.trim()
      ? truncateEnd(normalizeToolDisplay(preset.comment), 240)
      : `${preset.model}${preset.reasoning ? `; default reasoning: ${preset.reasoning}` : ""}`;
    return `- ${alias}: ${detail}`;
  });
  let configuredAliasDescription =
    "No agent-selectable model aliases are configured; omit this field.";
  if (selectableModels.length > 0) {
    const qualifier =
      selectableModels.length > 5 ? " (first 5 documented; all aliases are in the enum)" : "";
    configuredAliasDescription = `Configured aliases${qualifier}:\n${documentedModels.join("\n")}`;
  }
  const modelDescription = [
    "Optional agent-selectable alias from models.def. Direct provider/model values are not accepted. When omitted, the main model runs the child.",
    configuredAliasDescription,
  ].join("\n");

  const permissionNames = permissionProfiles.map((profile) => profile.name);
  const permissionsDescription = [
    `Optional permission profile for the child. When omitted, ${params.defaultPermissionProfile} applies. Only profiles within this run's own authority are listed.`,
    ...permissionProfiles.map((profile) => describePermissionProfile(profile.name, profile)),
  ].join("\n");

  const baseSchema = subagentDelegateBaseInputSchema.extend({
    options: modelProviderOptionsInputSchema
      .optional()
      .describe(MODEL_PROVIDER_OPTIONS_DESCRIPTION),
  });
  let schema = baseSchema as z.ZodType<ParsedSubagentDelegateInput>;
  if (permissionNames.length > 0) {
    const [firstName, ...remainingNames] = permissionNames;
    schema = baseSchema.extend({
      permissions: z
        .enum([firstName!, ...remainingNames])
        .optional()
        .describe(permissionsDescription),
    });
  }

  if (params.catalogSelection)
    return (schema as typeof baseSchema).extend({
      model: z
        .string()
        .optional()
        .describe(
          "Model alias or provider/model from model_catalog. Omit to use the main model. Choose a model suited to this task.",
        ),
      reasoning: modelReasoningEffortSchema
        .optional()
        .describe("Optional reasoning setting supported by the selected model."),
    });
  if (selectableModels.length === 0) return schema;

  const [firstAlias, ...remainingAliases] = selectableModels.map(([alias]) => alias);
  return (schema as typeof baseSchema).extend({
    model: z
      .enum([firstAlias!, ...remainingAliases])
      .optional()
      .describe(modelDescription),
    reasoning: modelReasoningEffortSchema
      .optional()
      .describe(
        "Optional reasoning-effort override for this child run. When omitted, the selected alias default applies.",
      ),
  });
}

/** Returns why the selection cannot run a child, or undefined when it can. */
export function subagentModelSelectionIssue(
  config: CoreConfig,
  selection: { model?: string; reasoning?: ModelReasoningEffort; options?: JSONObject },
  modelPresets: Readonly<Record<string, AgentSelectableModelPreset>> = config.models.def,
): string | undefined {
  const { model, reasoning, options } = selection;
  if (config.configVersion !== 3) {
    const selectable = Object.entries(modelPresets).filter(isSelectableModelPreset);
    if (model !== undefined && !selectable.some(([alias]) => alias === model))
      return `Model alias '${model}' is not available for agent selection`;
    if (reasoning !== undefined && selectable.length === 0)
      return "Reasoning override requires an agent-selectable model alias";
  }
  if (config.configVersion === 3 && (model !== undefined || reasoning !== undefined)) {
    const selected = projectModelCatalog(config).find(
      (entry) => entry.id === (model ?? config.models.main.model),
    );
    if (!selected || (reasoning !== undefined && !selected.reasoning.includes(reasoning)))
      return "Model or reasoning setting is unavailable; use model_catalog";
  }
  if (options === undefined) return undefined;
  const ref = model ?? config.models.main.model;
  const provider = modelSelectionProvider(config, modelPresets[ref]?.model ?? ref) ?? "unknown";
  return parseAgentProviderOptions(provider, options).match({
    ok: () => undefined,
    err: (error) => error.message,
  });
}

export function delegablePermissionProfiles(
  config: CoreConfig,
  currentRunProfile: string,
): ResolvedSubagentPermissionProfile[] {
  const configured = Object.keys(config.agent.subagents.permissions).map((name) =>
    resolveSubagentPermissionProfile(config, name),
  );
  if (currentRunProfile === "primary") return configured;
  const parent = resolveSubagentPermissionProfile(config, currentRunProfile);
  return configured.filter((profile) => isPermissionProfileWithin(profile, parent));
}

export type { SubagentDelegateOutput, SubagentMode, SubagentProfile };

const requestContextSchema = z.object({
  requestId: z.string(),
  sessionId: z.string(),
  requestClient: z.string(),
  subagentDepth: z.union([z.number(), z.string()]).optional(),
  subagentProfile: z.string().optional(),
  requestInitiator: z
    .object({ platform: z.string().trim().min(1), userId: z.string().trim().min(1) })
    .optional(),
  requestInitiatorSessionId: z.string().trim().min(1).optional(),
});

class SubagentDelegationError extends TaggedError("SubagentDelegationError")<{
  readonly operation: string;
  readonly cause: unknown;
  readonly message: string;
}> {}

function signalSubagentFailure(operation: string, message: string): never {
  return adaptToolResultToHost(
    Result.err(new SubagentDelegationError({ operation, cause: new Error(message), message })),
  );
}

async function captureSubagentOperation<T>(params: {
  readonly operation: string;
  readonly run: () => Promise<T>;
}): Promise<ResultType<T, SubagentDelegationError>> {
  const captured = (
    await Result.tryPromise({ try: params.run, catch: captureRuntimeError })
  ).mapError((error) =>
    projectCapturedRuntimeError(error, `Opaque subagent ${params.operation} failure`),
  );
  return captured.match<() => ResultType<T, SubagentDelegationError>>({
    ok: (value) => () => Result.ok(value),
    err: (error) => () => {
      const cause = preserveToolPanic(error);
      return Result.err(
        new SubagentDelegationError({
          operation: params.operation,
          cause,
          message: opaqueErrorMessage(cause, `Subagent ${params.operation} failed`),
        }),
      );
    },
  })();
}

function decodeRequestContext(
  context: unknown,
): ResultType<SubagentRequestContext, SubagentDelegationError> {
  const decoded = requestContextSchema.safeParse(context);
  if (decoded.success) {
    const initiator = decoded.data.requestInitiator;
    const { requestInitiator: _, ...common } = decoded.data;
    if (!initiator) return Result.ok(common);
    const protocol = getBuiltinSurfaceProtocol(initiator.platform);
    if (protocol) {
      return Result.ok({
        ...common,
        requestInitiator: {
          platform: protocol.platform,
          userId: initiator.userId,
        },
      });
    }
  }
  return Result.err(
    new SubagentDelegationError({
      operation: "decode_context",
      cause: decoded.error,
      message: "subagent_delegate requires request context",
    }),
  );
}

export function parseSubagentDepth(ctx: SubagentRequestContext): number {
  const raw = ctx.subagentDepth;
  if (typeof raw === "number" && Number.isFinite(raw)) {
    return Math.max(0, Math.trunc(raw));
  }
  if (typeof raw === "string") {
    const parsed = Number(raw);
    if (Number.isFinite(parsed)) {
      return Math.max(0, Math.trunc(parsed));
    }
  }
  return 0;
}

function generateSessionName(profile: SubagentProfile): string {
  const bytes = crypto.getRandomValues(new Uint8Array(4));
  const token = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
  return `${profile}-${token}`;
}

export function subagentTools(params: {
  idleTimeoutMs: number;
  maxDepth: number;
  /** "primary" or the delegating run's permission profile name. */
  runProfile: string;
  config: CoreConfig;
  modelPresets?: Readonly<Record<string, AgentSelectableModelPreset>>;
  delegatePromptOverlay?: string;
  contextAvailable?: boolean;
  orchestrateAvailable?: boolean;
  onDelegate?: (registration: SubagentDelegationRegistration) => Promise<SubagentDelegationHandle>;
}) {
  const selectableModels = Object.entries(params.modelPresets ?? {}).filter(
    isSelectableModelPreset,
  );
  const permissionProfiles = delegablePermissionProfiles(params.config, params.runProfile);
  const delegableProfileNames = new Set(permissionProfiles.map((profile) => profile.name));
  // The version-owned default applies whenever this run may grant it; a
  // narrower run falls back to its own profile.
  const versionDefault = params.config.agent.subagents.defaultPermissions;
  const defaultPermissionProfile = delegableProfileNames.has(versionDefault)
    ? versionDefault
    : resolveSubagentPermissionProfile(params.config, params.runProfile).name;
  const inputSchema = createSubagentDelegateInputSchema({
    selectableModels,
    permissionProfiles,
    defaultPermissionProfile,
    catalogSelection: params.config.configVersion === 3,
  });
  const description = [
    "Delegate a task to a subagent. Pick a model alias and, optionally, a permission profile.",
    "The subagent does not see this conversation or the user's persona files. Write the task with the context it needs.",
    "Use deferred mode by default.",
    "Use sync mode only when you need the result before the next useful action.",
    "Deferred acceptance means that the subagent started. It does not mean that the task is complete.",
    "After a deferred launch, do all work that does not need the subagent result.",
    "When no such work remains, call skip_reply with the reason you are waiting.",
    ...(params.orchestrateAvailable
      ? [
          "The result's workflowRunId identifies this assignment. Pass it as ref to orchestrate to send the subagent a message or interrupt it.",
          "When new work builds on what a finished subagent already read or changed, continue that subagent with orchestrate send and its ref, so it keeps its context. This tool always starts a new subagent with empty context; use it when the work needs a fresh read, such as a review of another subagent's work.",
        ]
      : ["Do not call tools only to wait or check the subagent status."]),
    ...(params.contextAvailable
      ? ["Pass workflowRunId as ref to context read to see the subagent's progress."]
      : []),
    "The runtime keeps the request open. It resumes you when a subagent_result arrives.",
    "Wait for all deferred results before you send the final response to the user.",
    "Use all relevant subagent results in the final response.",
    params.delegatePromptOverlay?.trim(),
  ]
    .filter((part): part is string => Boolean(part))
    .join("\n");
  const logger = createLogger({
    module: "tool:subagent_delegate",
  });

  return {
    subagent_delegate: tool({
      description,
      inputSchema,
      outputSchema: subagentDelegateOutputSchema,
      execute: async (input: SubagentDelegateInput, { abortSignal, context, toolCallId }) => {
        const selectionIssue = subagentModelSelectionIssue(
          params.config,
          input,
          params.modelPresets ?? {},
        );
        if (selectionIssue) signalSubagentFailure("validate_input", selectionIssue);
        if (input.permissions !== undefined && !delegableProfileNames.has(input.permissions)) {
          signalSubagentFailure(
            "authorize_delegation",
            `Permission profile '${input.permissions}' is not within this run's authority`,
          );
        }
        const decodedInput = inputSchema.safeParse(input);
        if (!decodedInput.success) {
          signalSubagentFailure("decode_input", decodedInput.error.message);
        }
        const parsed = decodedInput.data;
        const decodedContext = decodeRequestContext(context);
        const ctx = adaptToolResultToHost(decodedContext);
        const profile = parsed.permissions ?? defaultPermissionProfile;
        const mode = parsed.mode;
        const depth = parseSubagentDepth(ctx);

        if (!delegableProfileNames.has(profile)) {
          signalSubagentFailure(
            "authorize_delegation",
            `Permission profile '${profile}' is not within this run's authority`,
          );
        }

        if (depth >= params.maxDepth) {
          signalSubagentFailure(
            "authorize_delegation",
            "subagent_delegate is disabled in subagent runs (depth limit reached)",
          );
        }

        const idleTimeoutMs = params.idleTimeoutMs;
        const registration = buildSubagentDelegationRegistration({
          ctx,
          toolCallId,
          mode,
          profile,
          sessionName: generateSessionName(profile),
          task: parsed.task,
          title: parsed.title,
          idleTimeoutMs,
          depth: depth + 1,
          modelOverride: parsed.model,
          reasoningOverride: parsed.reasoning,
          ...(parsed.options ? { providerOptionsOverride: parsed.options } : {}),
        });
        const { sessionName, childRequestId, childSessionId } = registration;
        logger.info("subagent delegate start", {
          requestId: ctx.requestId,
          sessionId: ctx.sessionId,
          parentToolCallId: toolCallId,
          mode,
          profile,
          parentDepth: depth,
          childDepth: depth + 1,
          sessionName,
          stableNamedContinuation: registration.stableNamedContinuation,
          idleTimeoutMs,
          task: truncateEnd(parsed.task.replace(/\s+/g, " ").trim(), 240),
          modelOverride: parsed.model,
          reasoningOverride: parsed.reasoning,
          providerOptions: parsed.options,
        });

        const onDelegate = params.onDelegate;
        if (!onDelegate) {
          signalSubagentFailure(
            "start_delegation",
            "subagent delegation is unavailable in this runtime",
          );
        }

        const started = await captureSubagentOperation({
          operation: "start_delegation",
          run: () => onDelegate(registration),
        });
        const handle = adaptToolResultToHost(started);

        if (mode === "deferred") {
          logger.info("subagent delegate accepted", {
            requestId: ctx.requestId,
            sessionId: ctx.sessionId,
            parentToolCallId: toolCallId,
            childRequestId,
            childSessionId,
            workflowRunId: handle.runId,
            profile,
            mode: "deferred",
            idleTimeoutMs,
          });

          return {
            ok: true,
            mode: "deferred",
            status: "accepted",
            workflowRunId: handle.runId,
            permissions: profile,
            sessionName,
          };
        }

        let abortListener: (() => void) | null = null;
        if (abortSignal) {
          const onAbort = () => {
            void captureSubagentOperation({
              operation: "cancel_delegation",
              run: () => handle.cancel("parent request aborted"),
            });
          };
          if (abortSignal.aborted) onAbort();
          else {
            abortSignal.addEventListener("abort", onAbort, { once: true });
            abortListener = () => {
              abortSignal.removeEventListener("abort", onAbort);
            };
          }
        }

        const completed = await captureSubagentOperation({
          operation: "await_completion",
          run: () => handle.completion,
        }).finally(() => {
          abortListener?.();
        });
        const complete = completed.match<() => SubagentDelegateOutput>({
          err: (error) => () => {
            logger.error("subagent delegate failed", {
              requestId: ctx.requestId,
              sessionId: ctx.sessionId,
              parentToolCallId: toolCallId,
              childRequestId,
              childSessionId,
              profile,
              idleTimeoutMs,
              ...formatTaggedErrorForLog(error),
            });
            return adaptToolResultToHost<never, SubagentDelegationError>(Result.err(error));
          },
          ok: (outcome) => () => {
            const status = outcome.status;
            const ok = status === "resolved";
            logger.info("subagent delegate done", {
              requestId: ctx.requestId,
              sessionId: ctx.sessionId,
              parentToolCallId: toolCallId,
              childRequestId,
              childSessionId,
              profile,
              status,
              ok,
              idleTimeoutMs,
              workflowRunId: handle.runId,
            });
            return {
              ok,
              mode: "sync",
              status,
              workflowRunId: handle.runId,
              permissions: profile,
              sessionName,
              finalText: outcome.finalText,
              detail: outcome.detail,
            };
          },
        });
        return complete();
      },
    }),
  };
}
