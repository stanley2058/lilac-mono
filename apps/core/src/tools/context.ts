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

import { resolveOffsetTimeMs } from "../discovery/discovery-service";
import { parseDiscordMessageTarget } from "../surface/discord/discord-relay";
import { discordToolTargetRouting } from "../surface/discord/discord-tool-targets";
import { nativeThreadId } from "../surface/native/native-protocol";
import { subagentMessages, type SubagentReader } from "../surface/native/subagents";
import type { SurfaceThreadControlResolver } from "../surface/runtime-descriptor";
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
} from "../surface/thread-control";
import { formatThreadRef, parseThreadRef, type ThreadRef } from "../surface/thread-ref";
import type { SurfaceToolTargetRouting } from "../surface/protocol";
import type { RegisteredSurfacePlatform } from "../surface/types";
import type { TranscriptStore } from "../transcript/transcript-store";
import type { DurableWorkflowStore } from "../workflow/durable-workflow-store";
import type { WorkflowOperation, WorkflowRun } from "../workflow/workflow-domain";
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
import { redactSecrets } from "./bash-safety/format";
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
import { truncateDisplayPath, truncateDisplayText } from "./tool-args-display";
import { adaptToolResultToHost } from "./tool-result-adapters";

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

function createContextInputSchema(actions: readonly [ContextAction, ...ContextAction[]]) {
  const ref = z.string().trim().min(1).max(512).optional();
  return z.strictObject({
    action: z.enum(actions),
    query: z
      .string()
      .trim()
      .min(1)
      .max(500)
      .optional()
      .describe("search: a topic, or words that appear in a message."),
    in: ref.describe("search: only this native thread or Discord channel, as a ref."),
    since: z
      .string()
      .trim()
      .min(1)
      .max(64)
      .optional()
      .describe("search: only from this time on; ISO time or a duration ago such as 7d."),
    until: z
      .string()
      .trim()
      .min(1)
      .max(64)
      .optional()
      .describe("search: only up to this time; ISO time or a duration ago."),
    ref: ref.describe(
      "read: what to open. Add #<messageId> to open around that message, as search refs do.",
    ),
    view: z
      .enum(["messages", "activity"])
      .optional()
      .describe("read: messages (default) shows text; activity adds tool calls and their output."),
    before: z
      .string()
      .min(1)
      .max(256)
      .optional()
      .describe("read, list: cursor from a previous result, to page to older items."),
    after: z
      .string()
      .min(1)
      .max(256)
      .optional()
      .describe("read: cursor from a previous read, to page to newer items."),
    textOffset: z
      .number()
      .int()
      .min(0)
      .optional()
      .describe(
        "read: return only the item at ref, from this character on. Pass a truncated item's nextTextOffset with ref #<its id>.",
      ),
    client: z
      .enum(["native", "discord"])
      .optional()
      .describe(
        "search: only this surface, by default both. list with scope user: the surface, by default the one that started this run.",
      ),
    scope: z
      .enum(["conversation", "user"])
      .optional()
      .describe(
        "list: conversation (default) lists the subagents in this conversation, nested ones included; user lists the user's threads or runs.",
      ),
    kind: z
      .enum(["thread", "subagent", "workflow"])
      .optional()
      .describe("list with scope user: thread (default), subagent, or workflow."),
    state: z
      .enum(["active", "finished", "all"])
      .optional()
      .describe("list of subagents or workflows: active, finished, or all (default)."),
    limit: z
      .number()
      .int()
      .min(1)
      .max(100)
      .optional()
      .describe(
        `read, list: items returned per page, default ${DEFAULT_LIMIT}. search: results, default ${DEFAULT_SEARCH_LIMIT}, at most ${MAX_SEARCH_LIMIT}.`,
      ),
    maxCharsPerItem: z
      .number()
      .int()
      .min(1)
      .max(20_000)
      .optional()
      .describe(
        `read: characters kept per item, default ${DEFAULT_MAX_CHARS}. search: characters per snippet, default ${DEFAULT_SNIPPET_CHARS}.`,
      ),
  });
}

type ContextInput = z.output<ReturnType<typeof createContextInputSchema>>;

export function formatContextToolArgs(input: unknown): string {
  const decoded = createContextInputSchema(contextActions).safeParse(input);
  if (!decoded.success) return "";
  const { action, ref, query, scope } = decoded.data;
  const target = ref ? truncateDisplayPath(ref) : truncateDisplayText(query ?? scope ?? "");
  return ` ${[action, target].filter(Boolean).join(" ")}`;
}

export type ContextToolOptions = {
  readonly config: CoreConfig;
  readonly cwd: string;
  /** "primary" or the calling run's permission profile name. */
  readonly runProfile: string;
  /** Whether this run may act on targets with orchestrate, which list rows report. */
  readonly canControl: boolean;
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

/** The two page shapes the tool returns, typed so the log can count their entries. */
type ContextPage =
  | { readonly items: readonly object[] }
  | { readonly operations: readonly object[] };

/** A port to read a thread through, as whom, and whether tool calls may be shown. */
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

/** A time bound as a timestamp: an ISO time, or a duration before now. */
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
  const { itemId } = ref;
  if (input.before && input.after) return invalid("Pass before or after, not both");
  if (itemId && (input.before || input.after))
    return invalid("before and after page from a cursor; omit them, or omit # from ref");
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
  const inputSchema = createContextInputSchema(actions);

  async function currentConfig(): Promise<CoreConfig> {
    return (await directory.getConfig?.()) ?? options.config;
  }

  /** The surface this run works for: its own, or for a subagent the one that started it. */
  function runSurface(): string {
    return requestContext.requestInitiator?.platform ?? requestContext.requestClient;
  }

  /** The thread this run belongs to, or for a subagent the one it was started from. */
  function currentThread(): SurfaceThreadRef | null {
    const id = requestContext.requestInitiatorSessionId ?? requestContext.sessionId;
    const surface = runSurface();
    if (surface === "native") return { kind: "native", id: nativeThreadId(id) };
    return surface === "discord" ? { kind: "discord", id } : null;
  }

  /** The channel a Discord id or alias names. */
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
   * A restricted run may open only its own conversation. The returned ref names it by id, so an
   * alias that changes after this check cannot lead the read to another channel.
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

  /** Reads through the native user's own access when there is one, and through memory otherwise. */
  async function nativeReader(threadId: string): Promise<ThreadReader | null> {
    const { native } = directory;
    const relayed = targets.relayedThreadAccess(threadId);
    if (relayed) return { ...relayed, activity: true };
    const own = await targets.threadAccess("native");
    if (own && (!native || native.canRead(own.caller.userId, threadId)))
      return { ...own, activity: true };
    const port = options.threadControl?.resolve("native");
    return readsMemory && port ? { port, caller: null, activity: false } : null;
  }

  /** Any run that works for Discord may read the channels Lilac is allowed in. */
  async function discordReader(): Promise<ThreadReader | null> {
    const own = await targets.threadAccess("discord");
    if (own) return { ...own, activity: true };
    const port = options.threadControl?.resolve("discord");
    if (!port || !(readsMemory || runSurface() === "discord")) return null;
    return { port, caller: null, activity: false };
  }

  async function readThread(ref: SurfaceThreadRef, read: ThreadReadInput) {
    return Result.gen(async function* () {
      const reader = ref.kind === "native" ? await nativeReader(ref.id) : await discordReader();
      if (!reader) return denied(`This run cannot read ${formatThreadRef(ref.kind, ref.id)}`);
      const namesActivity = read.item && timelineItemMessageId(read.item.id) !== read.item.id;
      if ((restricted || !reader.activity) && (read.view === "activity" || namesActivity))
        return denied("This run can read only the messages of this thread, not its tool calls");
      const result = yield* Result.await(
        reader.port
          .read(reader.caller, ref.id, read)
          .then((value) => value.mapError((error) => new TargetDenied({ message: error.message }))),
      );
      const { threadId, ...page } = result;
      if (read.item && page.items.length === 0) return noItem(read.item.id);
      return Result.ok({
        kind: "thread" as const,
        ref: formatThreadRef(ref.kind, threadId),
        ...withoutHasMore(page),
      });
    });
  }

  /** An item read of a run's result, which `read` reports under the id `result`. */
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
      const window = timelineWindow(workflows.countOperations(run.runId), read);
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

  /** A keyset page of runs: at most `limit` rows, older than `before`, filtered by state. */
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

  /** One page of runs, given one more than the page holds so the cursor shows another page. */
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
      const known = yield* requireIdentity();
      const client = input.client ?? known.platform;
      const userIds = await targets.userIdsOn(known, client);
      if (userIds.length === 0) return denied(`This run's user has no linked ${client} account`);
      const kind = input.kind ?? "thread";
      if (kind !== "thread")
        return Result.ok(yield* Result.await(listUserRuns(client, userIds, { ...input, kind })));
      if (input.state) return invalid("state applies to subagent and workflow lists");
      return Result.ok(yield* Result.await(listUserThreads(client, userIds[0]!, input)));
    });
  }

  function requireIdentity(): ResultType<RunIdentity, TargetError> {
    const known = targets.identity();
    if (known) return Result.ok(known);
    return unavailable("This run has no verified surface user to list for");
  }

  /** The thread or channel `in` names, with a channel alias resolved to its id. */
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

  /** What a search covers: all this run may read, or for a restricted run its own conversation. */
  async function searchSources(
    within: SurfaceThreadRef | null,
  ): Promise<Pick<ContextSearchInput, "topics" | "native" | "discord">> {
    const known = targets.identity();
    const linked = known ? await targets.userIdsOn(known, "discord") : [];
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
      if (!input.query) return invalid("search requires query");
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
      const items = yield* Result.await(
        searchContext({
          ports: directory,
          config: await currentConfig(),
          query: input.query,
          ...(await searchSources(within)),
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
        ? "Search and read earlier messages of this conversation. Other conversations are not available to this run."
        : "Find and read past conversations, subagents, and workflow runs. Reading never changes the target.",
      `- search: finds the places where something was discussed${restricted ? "" : ", across native and Discord threads, or within one with in"}. matchedBy topic matched what a conversation was about; text matched the words of a message or a thread's title. read opens a result's ref at that place. A ref without #, such as a title match, opens at the newest items.`,
      "- read: opens a ref. Without a #position it shows the newest items. before and after page from there. after also finds items written since.",
      ...(restricted
        ? []
        : [
            "- list: this conversation's subagents by default, or with scope user the user's threads or runs. controllable marks the subagents orchestrate can message or stop.",
          ]),
      "Refs: native:<threadId>, discord:<channelId or alias>, or discord:<channelId>:<messageId> for the Lilac thread that a reply to that message continues. wfrun:… is a subagent or workflow run; wfrun:…#result is its result. Append #<item id> to name a place in a thread or run.",
      ...(requestContext.requestClient === "discord" && !restricted
        ? [
            "A message that native Lilac relayed here names its source in LILAC_META as relay.source.thread_id; read it as native:<that id>.",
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
