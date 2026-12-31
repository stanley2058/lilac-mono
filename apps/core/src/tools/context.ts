import type { AdapterPlatform } from "@stanley2058/lilac-event-bus";
import type { Level1ExecutionRequestContext } from "@stanley2058/lilac-plugin-runtime";
import {
  agentVisibleProviderOptions,
  createLogger,
  formatTaggedErrorForLog,
  redactErrorTextForLog,
  type CoreConfig,
} from "@stanley2058/lilac-utils";
import { tool } from "ai";
import { Result, type Result as ResultType } from "better-result";
import { z } from "zod";

import { resolveOffsetTimeMs } from "@stanley2058/lilac-conversation-memory/discovery-service";
import {
  discordToolTargetRouting,
  parseDiscordMessageTarget,
} from "@stanley2058/lilac-surface-contracts/discord/discord-tool-targets";
import { nativeThreadId } from "@stanley2058/lilac-surface-contracts/native/native-protocol";
import { subagentMessages, type SubagentReader } from "@stanley2058/lilac-surface-native/subagents";
import type { SurfaceThreadControlResolver } from "@stanley2058/lilac-surface-contracts/runtime-descriptor";
import {
  boundTimelineText,
  pageTimeline,
  projectThreadTimeline,
  sliceTimelineItem,
  timelineCursors,
  timelineItemMessageId,
  timelineWindow,
  type SurfaceThreadControlPort,
  type ThreadControlCaller,
  type ThreadReadInput,
  type ThreadTimelineItem,
} from "@stanley2058/lilac-surface-contracts/thread-control";
import {
  formatThreadRef,
  parseThreadRef,
  type ThreadRef,
} from "@stanley2058/lilac-surface-contracts/thread-ref";
import type { SurfaceToolTargetRouting } from "@stanley2058/lilac-surface-contracts/protocol";
import type { RegisteredSurfacePlatform } from "@stanley2058/lilac-surface-contracts/types";
import type { TranscriptStore } from "@stanley2058/lilac-transcript/transcript-store";
import type { DurableWorkflowStore } from "@stanley2058/lilac-workflow/durable-workflow-store";
import type { WorkflowOperation, WorkflowRun } from "@stanley2058/lilac-workflow/workflow-domain";
import {
  createAgentTargets,
  denied,
  invalid,
  storeFailure,
  TargetDenied,
  TargetInputInvalid,
  TargetOperationFailed,
  TERMINAL_RUN_STATES,
  unavailable,
  type RunIdentity,
  type TargetError,
} from "./agent-targets";
import { redactSecrets } from "@stanley2058/lilac-tool-results/secret-redaction";
import {
  listDiscordThreads,
  parseTimeCursor,
  searchContext,
  type ContextDirectoryPorts,
  type ContextSearchInput,
  type DirectoryClient,
  type NativeReader,
  type ThreadRow,
} from "./context-directory";
import {
  truncateDisplayPath,
  truncateDisplayText,
} from "@stanley2058/lilac-execution/tool-args-display";
import { adaptToolResultToHost } from "@stanley2058/lilac-utils/tool-result-adapters";

const DEFAULT_LIMIT = 20;
const DEFAULT_MAX_CHARS = 2_000;
const DEFAULT_SEARCH_LIMIT = 10;
const MAX_SEARCH_LIMIT = 50;
const DEFAULT_SNIPPET_CHARS = 300;
const RESULT_ITEM_ID = "result";
const OUTSIDE_TARGET = "The cursor or message is not in this target";

const contextActions = ["search", "read", "list"] as const;
type ContextAction = (typeof contextActions)[number];
const CONVERSATION_ACTIONS = ["search", "read"] as const satisfies readonly ContextAction[];

function createContextInputSchema(
  actions: readonly [ContextAction, ...ContextAction[]],
  restricted = false,
) {
  const ref = z.string().trim().min(1).max(512).optional();
  const describeIfTrusted = <T extends z.ZodTypeAny>(schema: T, text: string): T =>
    restricted ? schema : schema.describe(text);
  return z.strictObject({
    action: z.enum(actions),
    query: z
      .string()
      .trim()
      .min(1)
      .max(500)
      .optional()
      .describe("search: words to match in messages (all required). Pass query, about, or both."),
    about: z
      .string()
      .trim()
      .min(1)
      .max(500)
      .optional()
      .describe(
        "search: one-sentence topic naming people/projects/entities, matched to conversation summaries.",
      ),
    in: ref.describe("search: limit to one native:<threadId> or discord:<channelId> ref."),
    since: z
      .string()
      .trim()
      .min(1)
      .max(64)
      .optional()
      .describe("search: ISO time or relative duration (e.g. 7d)."),
    until: z
      .string()
      .trim()
      .min(1)
      .max(64)
      .optional()
      .describe("search: ISO time or relative duration."),
    ref: ref.describe("read: target ref (append #<itemId> to anchor; before/after override it)."),
    view: z
      .enum(["messages", "activity"])
      .optional()
      .describe(
        restricted
          ? "read: 'messages' only in restricted mode."
          : "read: 'messages' (default) or 'activity' (adds tool calls).",
      ),
    before: z
      .string()
      .min(1)
      .max(256)
      .optional()
      .describe(
        restricted
          ? "read: `before` from an earlier result, for older items."
          : "read/list: `before` from an earlier result, for older items.",
      ),
    after: z
      .string()
      .min(1)
      .max(256)
      .optional()
      .describe("read: `after` from an earlier result, for newer items."),
    textOffset: z
      .number()
      .int()
      .min(0)
      .optional()
      .describe("read: char offset into item at ref (use nextTextOffset)."),
    client: z
      .enum(["native", "discord"])
      .optional()
      .describe(
        restricted
          ? "search: surface filter (must match this conversation's surface)."
          : "search: one surface (default both). list(user): surface (default origin).",
      ),
    scope: describeIfTrusted(
      z.enum(["conversation", "user"]).optional(),
      "list: 'conversation' subagents (default) or 'user' threads/runs.",
    ),
    kind: describeIfTrusted(
      z.enum(["thread", "subagent", "workflow"]).optional(),
      "list(user): default 'thread'.",
    ),
    state: describeIfTrusted(
      z.enum(["active", "finished", "all"]).optional(),
      "list(subagent/workflow): default 'all'.",
    ),
    limit: z
      .number()
      .int()
      .min(1)
      .max(100)
      .optional()
      .describe(
        `${restricted ? "read" : "read/list"}: default ${DEFAULT_LIMIT}. search: default ${DEFAULT_SEARCH_LIMIT}, max ${MAX_SEARCH_LIMIT}.`,
      ),
    maxCharsPerItem: z
      .number()
      .int()
      .min(1)
      .max(20_000)
      .optional()
      .describe(
        `read: default ${DEFAULT_MAX_CHARS}. search snippet: default ${DEFAULT_SNIPPET_CHARS}.`,
      ),
  });
}

type ContextInput = z.output<ReturnType<typeof createContextInputSchema>>;

export function formatContextToolArgs(input: unknown): string {
  const decoded = createContextInputSchema(contextActions).safeParse(input);
  if (!decoded.success) return "";
  const { action, ref, query, about, scope } = decoded.data;
  const target = ref
    ? truncateDisplayPath(ref)
    : truncateDisplayText(query ?? about ?? scope ?? "");
  return ` ${[action, target].filter(Boolean).join(" ")}`;
}

export type ContextToolOptions = {
  readonly config: CoreConfig;
  readonly cwd: string;
  /** "primary" or the calling run's permission profile name. */
  readonly runProfile: string;
  readonly canControl: boolean;
  /** A heartbeat run, or a subagent of one, which has no user of its own. */
  readonly heartbeat?: boolean;
  readonly requestContext: Level1ExecutionRequestContext<RegisteredSurfacePlatform>;
  readonly workflows?: DurableWorkflowStore;
  readonly transcripts?: Pick<TranscriptStore, "getRequestTranscript">;
  readonly liveSubagents?: () => SubagentReader | undefined;
  readonly threadControl?: SurfaceThreadControlResolver;
  readonly directory: ContextDirectoryPorts;
};

const logger = createLogger({ module: "tool:context" });
const discordTargets: SurfaceToolTargetRouting<"discord"> = discordToolTargetRouting;

type SurfaceThreadRef = ThreadRef & { readonly kind: DirectoryClient };

/** Typed so the log can count their entries. */
type ContextPage =
  | { readonly items: readonly object[] }
  | { readonly operations: readonly object[] };

/** `activity` is whether tool calls may be shown. */
type ThreadReader = {
  readonly port: SurfaceThreadControlPort;
  readonly caller: ThreadControlCaller | null;
  readonly activity: boolean;
};

function runResultText(run: WorkflowRun): string | null {
  if (run.resultArtifact) return "The result is stored as an artifact; use workflow.run.get.";
  if (run.result === null) return null;
  return typeof run.result === "string" ? run.result : JSON.stringify(run.result);
}

function isoTime(ms: number): string {
  return new Date(ms).toISOString();
}

function directoryFailure(error: Error): TargetOperationFailed {
  return new TargetOperationFailed({ message: error.message });
}

function invalidInput(error: Error): TargetInputInvalid {
  return new TargetInputInvalid({ message: error.message });
}

function noItem(id: string) {
  return invalid(`No item '${id}' in this target`);
}

/** `before` is left out when no older items remain, so results need no `hasMore`. */
function withoutHasMore<T extends { readonly hasMore: boolean }>(page: T): Omit<T, "hasMore"> {
  const { hasMore: _hasMore, ...rest } = page;
  return rest;
}

function searchTime(
  field: "since" | "until",
  value: string | undefined,
): ResultType<number | undefined, TargetError> {
  if (value === undefined) return Result.ok(undefined);
  return resolveOffsetTimeMs(value, Date.now()).mapError(
    () =>
      new TargetInputInvalid({
        message: `${field} must be an ISO time or a duration ago such as 7d`,
      }),
  );
}

function readInput(input: ContextInput, ref: ThreadRef): ResultType<ThreadReadInput, TargetError> {
  if (input.before && input.after) return invalid("Pass before or after, not both");
  const cursor = input.before ?? input.after;
  if (cursor && input.textOffset !== undefined)
    return invalid("textOffset reads one item; omit before and after");
  // Agents keep the ref they opened while they page, so a cursor takes over from its item.
  const itemId = cursor ? undefined : ref.itemId;
  if (input.textOffset !== undefined && !itemId)
    return invalid("textOffset needs a ref that names an item, such as <ref>#<item id>");
  // A run's result is one item outside the run's timeline, so there is no page around it.
  const oneItem =
    input.textOffset !== undefined || (ref.kind === "run" && itemId === RESULT_ITEM_ID);
  return Result.ok({
    view: input.view ?? "messages",
    limit: input.limit ?? DEFAULT_LIMIT,
    maxCharsPerItem: input.maxCharsPerItem ?? DEFAULT_MAX_CHARS,
    ...(input.before ? { before: input.before } : {}),
    ...(input.after ? { after: input.after } : {}),
    ...(itemId && oneItem ? { item: { id: itemId, textOffset: input.textOffset ?? 0 } } : {}),
    ...(itemId && !oneItem ? { around: itemId } : {}),
  });
}

export function createContextTool(options: ContextToolOptions) {
  const { requestContext, directory } = options;
  const targets = createAgentTargets({
    ...options,
    ...(directory.native ? { native: directory.native } : {}),
  });
  const restricted = requestContext.safetyMode === "restricted";
  /**
   * The memory index gives every other run all retained native threads and allowlisted Discord
   * channels, the same content automatic recall and `conversation.thread.*` already draw on.
   */
  const readsMemory = !restricted && directory.conversationThreads !== undefined;
  const actions: readonly [ContextAction, ...ContextAction[]] = restricted
    ? CONVERSATION_ACTIONS
    : contextActions;
  const inputSchema = createContextInputSchema(actions, restricted);

  async function currentConfig(): Promise<CoreConfig> {
    return (await directory.getConfig?.()) ?? options.config;
  }

  function runSurface(): string {
    return requestContext.requestInitiator?.platform ?? requestContext.requestClient;
  }

  function currentThread(): SurfaceThreadRef | null {
    const id = requestContext.requestInitiatorSessionId ?? requestContext.sessionId;
    const surface = runSurface();
    if (surface === "native") return { kind: "native", id: nativeThreadId(id) };
    return surface === "discord" ? { kind: "discord", id } : null;
  }

  async function discordChannelId(selector: string): Promise<ResultType<string, TargetError>> {
    const adapter = directory.discordAdapter?.();
    if (!adapter) return unavailable("Discord is unavailable in this runtime");
    const resolved = await discordTargets.resolveSession({
      selector,
      adapter,
      getConfig: currentConfig,
    });
    return resolved.mapError(invalidInput).map((session) => session.sessionRef.channelId);
  }

  async function namesThread(ref: ThreadRef, thread: SurfaceThreadRef): Promise<boolean> {
    if (ref.kind !== thread.kind) return false;
    const id = parseDiscordMessageTarget(ref.id)?.channelId ?? ref.id;
    if (id === thread.id) return true;
    if (ref.kind !== "discord") return false;
    return (await discordChannelId(id)).match({
      ok: (channelId) => channelId === thread.id,
      err: () => false,
    });
  }

  /**
   * The returned ref names the conversation by id, so an alias that changes after this check cannot
   * lead the read to another channel.
   */
  async function authorizeRestricted(ref: ThreadRef): Promise<ResultType<ThreadRef, TargetError>> {
    if (!restricted) return Result.ok(ref);
    const current = currentThread();
    if (!current) return denied("This run cannot read conversations");
    if (await namesThread(ref, current))
      return Result.ok(parseDiscordMessageTarget(ref.id) ? ref : { ...ref, id: current.id });
    return denied(
      `This run can read only its own conversation, ${formatThreadRef(current.kind, current.id)}`,
    );
  }

  async function nativeReader(
    threadId: string,
  ): Promise<ResultType<ThreadReader | null, TargetError>> {
    const { native } = directory;
    const relayed = targets.relayedThreadAccess(threadId);
    if (relayed) return Result.ok({ ...relayed, activity: true });
    return (await targets.threadAccess("native")).map((own) => {
      if (own && (!native || native.canRead(own.caller.userId, threadId)))
        return { ...own, activity: true };
      const port = options.threadControl?.resolve("native");
      return readsMemory && port ? { port, caller: null, activity: false } : null;
    });
  }

  /** Any run that works for Discord may read the channels Lilac is allowed in. */
  async function discordReader(): Promise<ResultType<ThreadReader | null, TargetError>> {
    const port = options.threadControl?.resolve("discord");
    const shared =
      port && (readsMemory || runSurface() === "discord")
        ? { port, caller: null, activity: false }
        : null;
    const own = await targets.threadAccess("discord");
    if (own.isErr()) return shared ? Result.ok(shared) : Result.err(own.error);
    return Result.ok(own.value ? { ...own.value, activity: true } : shared);
  }

  async function readThread(ref: SurfaceThreadRef, read: ThreadReadInput) {
    return Result.gen(async function* () {
      const reader = yield* Result.await(
        ref.kind === "native" ? nativeReader(ref.id) : discordReader(),
      );
      if (!reader) return denied(`This run cannot read ${formatThreadRef(ref.kind, ref.id)}`);
      const namesActivity = read.item && timelineItemMessageId(read.item.id) !== read.item.id;
      if ((restricted || !reader.activity) && (read.view === "activity" || namesActivity))
        return denied("This run can read only the messages of this thread, not its tool calls");
      const result = yield* Result.await(
        reader.port
          .read(reader.caller, ref.id, read)
          .then((value) => value.mapError((error) => new TargetDenied({ message: error.message }))),
      );
      const { threadId, parentThreadId, ...page } = result;
      if (read.item && page.items.length === 0) return noItem(read.item.id);
      return Result.ok({
        kind: "thread" as const,
        ref: formatThreadRef(ref.kind, threadId),
        // A restricted run cannot open the parent.
        ...(parentThreadId && !restricted
          ? { parentRef: formatThreadRef(ref.kind, parentThreadId) }
          : {}),
        ...withoutHasMore(page),
      });
    });
  }

  function resultItem(
    resultText: string | null,
    item: { readonly textOffset: number },
    maxChars: number,
  ): ThreadTimelineItem[] {
    if (resultText === null) return [];
    return [
      {
        id: RESULT_ITEM_ID,
        role: "assistant",
        kind: "text",
        ...boundTimelineText(resultText, maxChars, item.textOffset),
      },
    ];
  }

  async function readSubagent(run: WorkflowRun, read: ThreadReadInput) {
    return Result.gen(async function* () {
      const target = run.completionTarget;
      if (target.kind !== "live_parent") return unavailable("Not a subagent run");
      yield* Result.await(targets.authorizeSubagentRead(run));
      const operation = yield* targets.latestAgentOperation(run);
      const requestId = operation?.requestId ?? target.childRequestId;
      const live = options
        .liveSubagents?.()
        ?.readSubagentSnapshot(target.childSessionId, requestId, true);
      const saved = live
        ? null
        : yield* (
            options.transcripts?.getRequestTranscript?.({ requestId }) ?? Result.ok(null)
          ).mapError(storeFailure);
      // Item IDs name activities by their message, as they did before transcript tool parts took
      // call-derived IDs, so IDs from an earlier read still select the same item.
      const display = subagentMessages(
        live?.messages ?? saved?.messages ?? [],
        live?.streaming,
        live?.activeTools,
      ).map((message) => ({
        ...message,
        parts: message.parts.map((part) =>
          part.type === "data-activity" ? { ...part, id: message.id } : part,
        ),
      }));
      const resultText = TERMINAL_RUN_STATES.has(run.state) ? runResultText(run) : null;
      const header = {
        kind: "subagent" as const,
        ref: run.runId,
        state: run.state,
        running: !TERMINAL_RUN_STATES.has(run.state),
      };
      if (read.item) {
        const items =
          read.item.id === RESULT_ITEM_ID
            ? resultItem(resultText, read.item, read.maxCharsPerItem)
            : sliceTimelineItem(
                projectThreadTimeline(display, "activity", Number.MAX_SAFE_INTEGER),
                read.item,
                read.maxCharsPerItem,
              );
        if (items.length === 0) return noItem(read.item.id);
        return Result.ok({ ...header, items });
      }
      const page = pageTimeline(
        projectThreadTimeline(display, read.view, read.maxCharsPerItem),
        read,
      );
      if (!page) return invalid(OUTSIDE_TARGET);
      const policy = yield* operation?.requestId
        ? targets
            .requireWorkflows()
            .andThen((workflows) =>
              workflows
                .getWorkflowRequestDispatchPolicy(operation.requestId!)
                .mapError(storeFailure),
            )
        : Result.ok(null);
      const reasoning = policy?.resolvedModelRequest.reasoning;
      const effectiveOptions = policy
        ? agentVisibleProviderOptions(
            policy.resolvedModelRequest.provider,
            policy.resolvedModelRequest.providerOptions,
          )
        : undefined;
      return Result.ok({
        ...header,
        profile: target.profile,
        sessionName: target.sessionName,
        ...(target.title ? { title: target.title } : {}),
        ...(policy ? { model: policy.resolvedModelRequest.spec } : {}),
        ...(reasoning ? { reasoning } : {}),
        ...(effectiveOptions ? { options: effectiveOptions } : {}),
        ...(run.terminalDetail ? { detail: run.terminalDetail } : {}),
        ...(resultText === null
          ? {}
          : { result: boundTimelineText(resultText, read.maxCharsPerItem) }),
        ...withoutHasMore(page),
      });
    });
  }

  function operationRow(operation: WorkflowOperation, maxChars: number, textOffset = 0) {
    return {
      operationId: operation.operationId,
      kind: operation.kind,
      ...(operation.label ? { label: operation.label } : {}),
      state: operation.state,
      ...(operation.error
        ? { error: boundTimelineText(operation.error, maxChars, textOffset) }
        : {}),
    };
  }

  async function readWorkflow(run: WorkflowRun, read: ThreadReadInput) {
    return Result.gen(async function* () {
      const revision = yield* Result.await(targets.authorizeWorkflowRead(run));
      const workflows = yield* targets.requireWorkflows();
      const header = { kind: "workflow" as const, ref: run.runId, state: run.state };
      const operationId = read.item?.id ?? read.around;
      if (operationId && operationId !== RESULT_ITEM_ID) {
        const operation = yield* workflows
          .getOperation(run.runId, operationId)
          .mapError(storeFailure);
        if (!operation) return noItem(operationId);
        const row = operationRow(operation, read.maxCharsPerItem, read.item?.textOffset);
        return Result.ok({ ...header, operations: [row] });
      }
      if (read.item) {
        const resultText = TERMINAL_RUN_STATES.has(run.state) ? runResultText(run) : null;
        const items = resultItem(resultText, read.item, read.maxCharsPerItem);
        if (items.length === 0) return invalid("This workflow run has no result yet");
        return Result.ok({ ...header, items });
      }
      const count = yield* workflows.countOperations(run.runId).mapError(storeFailure);
      const window = timelineWindow(count, read);
      if (!window) return invalid(OUTSIDE_TARGET);
      const items =
        window.end > window.start
          ? yield* workflows
              .listOperations(run.runId, {
                offset: window.start,
                limit: window.end - window.start,
              })
              .mapError(storeFailure)
          : [];
      const resultText = TERMINAL_RUN_STATES.has(run.state) ? runResultText(run) : null;
      return Result.ok({
        ...header,
        name: revision.name,
        ...(run.terminalDetail ? { detail: run.terminalDetail } : {}),
        ...withoutHasMore(timelineCursors(window)),
        operations: items.map((operation) => operationRow(operation, read.maxCharsPerItem)),
        ...(resultText === null
          ? {}
          : { result: boundTimelineText(resultText, read.maxCharsPerItem) }),
      });
    });
  }

  function runPage(input: ContextInput) {
    return parseTimeCursor(input.before)
      .mapError(invalidInput)
      .map((before) => ({
        limit: input.limit ?? DEFAULT_LIMIT,
        ...(before ? { before: { createdAt: before.time, runId: before.id } } : {}),
        ...(input.state === "active" ? { terminal: false } : {}),
        ...(input.state === "finished" ? { terminal: true } : {}),
      }));
  }

  function subagentRow(run: WorkflowRun, selfRunId: string | null) {
    return Result.gen(function* () {
      const target = run.completionTarget;
      if (target.kind !== "live_parent") return Result.ok([]);
      const workflows = yield* targets.requireWorkflows();
      const parent = yield* workflows
        .getOperationByRequestId(target.parentRequestId)
        .mapError(storeFailure);
      return Result.ok([
        {
          kind: "subagent" as const,
          ref: run.runId,
          ...(run.origin.client ? { client: run.origin.client } : {}),
          ...(parent ? { parentRef: parent.runId } : {}),
          ...(target.title ? { title: target.title } : {}),
          profile: target.profile,
          state: run.state,
          startedAt: isoTime(run.startedAt ?? run.createdAt),
          ...(run.terminalAt ? { endedAt: isoTime(run.terminalAt) } : {}),
          controllable: targets
            .authorizeSubagentControl(run)
            .match({ ok: () => true, err: () => false }),
          self: run.runId === selfRunId,
        },
      ]);
    });
  }

  function workflowRow(run: WorkflowRun) {
    return Result.gen(function* () {
      const workflows = yield* targets.requireWorkflows();
      const revision = yield* workflows.getRevision(run.revisionId).mapError(storeFailure);
      return Result.ok([
        {
          kind: "workflow" as const,
          ref: run.runId,
          ...(run.origin.client ? { client: run.origin.client } : {}),
          ...(revision ? { name: revision.name } : {}),
          state: run.state,
          startedAt: isoTime(run.startedAt ?? run.createdAt),
          ...(run.terminalAt ? { endedAt: isoTime(run.terminalAt) } : {}),
        },
      ]);
    });
  }

  /** Takes one more run than the page holds, so the cursor shows another page. */
  function runRows(runs: readonly WorkflowRun[], limit: number) {
    return Result.gen(function* () {
      const selfRunId = yield* targets.callerRunId();
      const page = runs.slice(0, limit);
      const items = [];
      for (const run of page)
        items.push(
          ...(run.completionTarget.kind === "live_parent"
            ? yield* subagentRow(run, selfRunId)
            : yield* workflowRow(run)),
        );
      const last = page.at(-1);
      return Result.ok({
        items,
        ...(last && runs.length > page.length ? { before: `${last.createdAt}_${last.runId}` } : {}),
      });
    });
  }

  function listConversation(input: ContextInput) {
    return Result.gen(function* () {
      if ((input.kind ?? "subagent") !== "subagent" || input.client)
        return invalid(
          "scope conversation lists subagents; use scope user for threads, workflows, or another client",
        );
      const page = yield* runPage(input);
      const workflows = yield* targets.requireWorkflows();
      const root = yield* targets.callerRootSession();
      const runs = yield* workflows
        .listSubagentRuns(root, 0, { ...page, throughWorkflows: true })
        .mapError(storeFailure);
      return runRows(runs, page.limit);
    });
  }

  async function listUserThreads(
    client: AdapterPlatform,
    userId: string,
    input: ContextInput,
  ): Promise<ResultType<{ items: ThreadRow[]; before?: string }, TargetError>> {
    const limit = input.limit ?? DEFAULT_LIMIT;
    const native = options.directory.native;
    const discord = options.directory.discordAdapter?.();
    if (client === "native" && native)
      return native
        .threads(userId, { limit, ...(input.before ? { cursor: input.before } : {}) })
        .mapError(directoryFailure)
        .map((page) => ({
          items: page.items.map((thread) => ({
            kind: "thread" as const,
            ref: formatThreadRef("native", thread.id),
            title: thread.title,
            updatedAt: isoTime(thread.updatedAt),
            active: thread.active,
          })),
          ...(page.nextCursor ? { before: page.nextCursor } : {}),
        }));
    if (client === "discord" && discord)
      return (
        await listDiscordThreads({
          adapter: discord,
          config: await currentConfig(),
          limit,
          ...(input.before ? { cursor: input.before } : {}),
        })
      ).mapError(directoryFailure);
    return unavailable(`Listing ${client} threads is unavailable in this runtime`);
  }

  async function listUserRuns(
    client: AdapterPlatform,
    userIds: readonly string[],
    input: ContextInput & { kind: "subagent" | "workflow" },
  ) {
    return Result.gen(async function* () {
      const page = yield* runPage(input);
      const workflows = yield* targets.requireWorkflows();
      // Workflow runs are readable only within this run's project, so list only those.
      const project =
        input.kind === "workflow" ? yield* Result.await(targets.projectScope()) : undefined;
      const runs = yield* workflows
        .listRunsByOriginUser({
          client,
          userIds,
          kind: input.kind,
          ...(project ? { canonicalProjectId: project } : {}),
          ...page,
          limit: page.limit + 1,
        })
        .mapError(storeFailure);
      return runRows(runs, page.limit);
    });
  }

  async function listUser(input: ContextInput) {
    return Result.gen(async function* () {
      const known = yield* Result.await(listedUser());
      const client = input.client ?? known.platform;
      const userIds = yield* Result.await(targets.userIdsOn(known, client));
      if (userIds.length === 0) return denied(`This run's user has no linked ${client} account`);
      const kind = input.kind ?? "thread";
      if (kind !== "thread")
        return Result.ok(yield* Result.await(listUserRuns(client, userIds, { ...input, kind })));
      if (input.state) return invalid("state applies to subagent and workflow lists");
      return Result.ok(yield* Result.await(listUserThreads(client, userIds[0]!, input)));
    });
  }

  /** A heartbeat run lists for the configured owner, as its `surface.*` calls act for them. */
  async function listedUser(): Promise<ResultType<RunIdentity, TargetError>> {
    const known = targets.identity();
    if (known) return Result.ok(known);
    if (!options.heartbeat) return unavailable("This run has no verified surface user to list for");
    const { ownerId } = (await currentConfig()).surface.native.auth;
    return Result.ok({ platform: "native", userId: ownerId });
  }

  async function searchScope(ref: string): Promise<ResultType<SurfaceThreadRef, TargetError>> {
    return Result.gen(async function* () {
      const parsed = yield* parseThreadRef(ref).mapError(invalidInput);
      if (parsed.kind === "run" || parseDiscordMessageTarget(parsed.id))
        return invalid("in takes native:<threadId> or discord:<channelId>");
      if (parsed.kind === "native") return Result.ok({ kind: "native" as const, id: parsed.id });
      const id = yield* Result.await(discordChannelId(parsed.id));
      return Result.ok({ kind: "discord" as const, id });
    });
  }

  async function searchSources(
    within: SurfaceThreadRef | null,
  ): Promise<Pick<ContextSearchInput, "topics" | "native" | "discord">> {
    const known = targets.identity();
    const linked = known ? (await targets.userIdsOn(known, "discord")).unwrapOr([]) : [];
    return {
      // Summaries come only from memory. A restricted run keeps those of its own conversation.
      topics: readsMemory || within !== null,
      native: nativeSearchReader(known),
      discord: readsMemory || runSurface() === "discord" || linked.length > 0,
    };
  }

  function nativeSearchReader(known: RunIdentity | null): NativeReader | null {
    if (readsMemory) return { kind: "memory" };
    return known?.platform === "native" ? { kind: "user", id: known.userId } : null;
  }

  async function search(input: ContextInput) {
    return Result.gen(async function* () {
      if (!input.query && !input.about) return invalid("search requires query or about");
      if (input.ref) return invalid("search takes in, not ref, to stay within one thread");
      if (input.client && input.in) return invalid("Pass client or in, not both");
      const since = yield* searchTime("since", input.since);
      const until = yield* searchTime("until", input.until);
      if (since !== undefined && until !== undefined && since >= until)
        return invalid("since must be before until");
      const asked = input.in ? yield* Result.await(searchScope(input.in)) : null;
      if (asked) yield* Result.await(authorizeRestricted(asked));
      const within = asked ?? (restricted ? currentThread() : null);
      if (restricted && !within) return denied("This run cannot read conversations");
      if (within && input.client && input.client !== within.kind)
        return denied(`This run can search only its own conversation, which is on ${within.kind}`);
      const sources = await searchSources(within);
      if (!input.query && !(sources.topics && directory.conversationThreads))
        return unavailable(
          "about matches conversation summaries, which this run cannot search; pass query",
        );
      const items = yield* Result.await(
        searchContext({
          ports: directory,
          config: await currentConfig(),
          ...(input.query ? { query: input.query } : {}),
          ...(input.about ? { about: input.about } : {}),
          ...sources,
          ...(within ? { within: { client: within.kind, id: within.id } } : {}),
          ...(input.client ? { client: input.client } : {}),
          ...(since === undefined ? {} : { since }),
          ...(until === undefined ? {} : { until }),
          limit: Math.min(input.limit ?? DEFAULT_SEARCH_LIMIT, MAX_SEARCH_LIMIT),
          snippetChars: input.maxCharsPerItem ?? DEFAULT_SNIPPET_CHARS,
        }).then((found) => found.mapError(directoryFailure)),
      );
      return Result.ok({ items });
    });
  }

  async function read(input: ContextInput): Promise<ResultType<ContextPage, TargetError>> {
    return Result.gen(async function* () {
      if (!input.ref) return invalid("read requires ref");
      const asked = yield* parseThreadRef(input.ref).mapError(invalidInput);
      const ref = yield* Result.await(authorizeRestricted(asked));
      const request = yield* readInput(input, ref);
      if (ref.kind !== "run") return await readThread({ kind: ref.kind, id: ref.id }, request);
      const run = yield* targets.loadRun(ref.id);
      return run.completionTarget.kind === "live_parent"
        ? await readSubagent(run, request)
        : await readWorkflow(run, request);
    });
  }

  async function execute(input: ContextInput): Promise<ResultType<ContextPage, TargetError>> {
    switch (input.action) {
      case "search":
        return await search(input);
      case "read":
        return await read(input);
      case "list":
        if (restricted) return denied("This run can read only its own conversation");
        if (input.ref) return invalid("list does not take a ref; use read to open one");
        return input.scope === "user" ? await listUser(input) : listConversation(input);
    }
  }

  return tool({
    description: [
      restricted
        ? "Read-only search and read of this conversation only."
        : "Read-only lookup of conversations, subagents, and workflow runs (prefer over discovery.search, conversation.thread.*, surface.*).",
      "- search: query matches messages (all words) and summaries; about matches summaries only (matchedBy: topic|text). Pass either or both. Open hits with read.",
      "- read: opens ref at #<itemId> or newest items. To page, or to check for newer items, pass the before or after value from an earlier result; #<itemId> is then ignored.",
      ...(restricted
        ? []
        : [
            "- list: this conversation's subagents by default (controllable marks orchestrate-able ones), or user threads/runs with scope='user'.",
            "Refs: native:<threadId>, discord:<channelId|alias>, discord:<channelId>:<messageId> (reply thread), wfrun:… (#result for output); append #<itemId> to anchor.",
          ]),
      ...(requestContext.requestClient === "discord" && !restricted
        ? [
            "Relayed native messages list relay.source.thread_id in LILAC_META (read as native:<id>).",
          ]
        : []),
    ].join("\n"),
    inputSchema,
    execute: async (input, { toolCallId }) => {
      const startedAt = Date.now();
      const fields = {
        action: input.action,
        requestId: requestContext.requestId,
        sessionId: requestContext.sessionId,
        requestClient: requestContext.requestClient,
        toolCallId,
      };
      logger.info("context start", {
        ...fields,
        ...input,
        ...(input.query ? { query: redactErrorTextForLog(redactSecrets(input.query)) } : {}),
        ...(input.about ? { about: redactErrorTextForLog(redactSecrets(input.about)) } : {}),
      });
      const result = (await execute(input))
        .tap((page) => {
          logger.info("context done", {
            ...fields,
            durationMs: Date.now() - startedAt,
            itemCount: ("items" in page ? page.items : page.operations).length,
          });
        })
        .tapError((error) => {
          logger.warn("context failed", {
            ...fields,
            durationMs: Date.now() - startedAt,
            ...formatTaggedErrorForLog(error),
          });
        });
      return adaptToolResultToHost(result);
    },
  });
}
