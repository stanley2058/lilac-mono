import type { NativeRuntimeOptions } from "../../../src/surface/native/runtime";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { Result } from "better-result";
import { MockLanguageModelV4, simulateReadableStream } from "ai/test";
import { createNativeIntegrationFixture, nativeFixtureTextResponse } from "./integration-fixture";
import type { seedNativeBrowserFixture } from "./browser-seed";
import { restoreNativeBrowserSnapshot } from "./browser-snapshot";
import type { NativeStore } from "../../../src/surface/native/store";
import type { DurableWorkflowStore } from "../../../src/workflow/durable-workflow-store";
import { seedNativeWorkflowRun } from "./workflow-fixture";
import { seedNativeSubagent } from "./subagent-fixture";
import type { SqliteTranscriptStore } from "../../../src/transcript/transcript-store";
import type { StoredMessageV1 } from "@stanley2058/lilac-event-bus";
import { createHash } from "node:crypto";
import { createFixtureMcp } from "./mcp-fixture";
import { startFixtureVoice } from "./fixture-voice";

const HTML_PREVIEW_ICON =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="#8b5cf6" stroke-width="2" stroke-linecap="round"><path d="M3 12h4l3-8 4 16 3-8h4"/></svg>';

// A CDN chart library, a local image the snapshot inlines, and the theme variables.
const HTML_PREVIEW_PAGE = `<!doctype html>
<html>
  <head>
    <script src="https://cdn.jsdelivr.net/npm/chart.js@4.4.7/dist/chart.umd.min.js"></script>
    <style>
      header { display: flex; align-items: center; gap: 8px; margin-bottom: 12px; }
      header img { width: 20px; height: 20px; }
      h4 { margin: 0; font-weight: 600; }
      .stats { display: flex; gap: 12px; margin-top: 12px; }
      .stat { flex: 1; padding: 12px 16px; border: 1px solid var(--border); border-radius: var(--radius); }
      .stat b { display: block; font-size: 18px; }
      .stat span { color: var(--muted-foreground); font-size: 12px; }
    </style>
  </head>
  <body>
    <header><img src="./runner.svg" alt="" /><h4>Runs this week</h4></header>
    <div style="height: 220px"><canvas id="runs"></canvas></div>
    <div class="stats">
      <div class="stat"><b>312</b><span>Total runs</span></div>
      <div class="stat" style="color: var(--success)"><b>97.4%</b><span>Succeeded</span></div>
      <div class="stat"><b>81</b><span>Busiest day</span></div>
    </div>
    <script>
      const css = (name) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();
      const chart = new Chart(document.getElementById("runs"), {
        type: "bar",
        data: {
          labels: ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"],
          datasets: [{ data: [42, 68, 55, 81, 34, 18, 14], borderRadius: 6 }],
        },
        options: { maintainAspectRatio: false, plugins: { legend: { display: false } } },
      });
      function paint() {
        chart.data.datasets[0].backgroundColor = css("--chart-1");
        chart.options.scales.x.ticks.color = css("--muted-foreground");
        chart.options.scales.y.ticks.color = css("--muted-foreground");
        chart.options.scales.x.grid.color = "transparent";
        chart.options.scales.y.grid.color = css("--border");
        chart.update();
      }
      paint();
      new MutationObserver(paint).observe(document.getElementById("lilac-theme"), {
        childList: true,
        characterData: true,
        subtree: true,
      });
    </script>
  </body>
</html>
`;

const fixtureQuestions = [
  {
    id: "target",
    header: "Deploy target",
    question: "Where should I deploy the preview build?",
    options: [
      {
        id: "link",
        label: "Preview link",
        description: "Create an isolated link that expires in 7 days.",
      },
      {
        id: "staging",
        label: "Staging",
        description: "Replace the shared staging build. Teammates see it right away.",
      },
    ],
  },
  {
    id: "database",
    header: "Database",
    question: "Which data should the preview use?",
    options: [
      {
        id: "snapshot",
        label: "Nightly snapshot",
        description: "Copy last night's data with personal fields removed.",
      },
      { id: "empty", label: "Empty", description: "Start with the schema and fixture users only." },
      {
        id: "replica",
        label: "Read replica",
        description: "Read live production data. Writes stay disabled.",
      },
    ],
  },
  {
    id: "notify",
    header: "Notify",
    question: "Who should get the preview link?",
    options: [
      { id: "me", label: "Just me", description: "Send the link only to you." },
      { id: "team", label: "Team channel", description: "Post the link in #web-previews." },
    ],
  },
];

// Question replies use the ordinary input path with their original prompt context.
async function fixtureStream({ prompt }: Parameters<MockLanguageModelV4["doStream"]>[0]) {
  const last = prompt.at(-1);
  if (last?.role === "tool") return nativeFixtureTextResponse("NO_REPLY");
  const request = JSON.stringify(prompt.findLast((item) => item.role === "user"));
  if (request.includes("question_result") || request.includes("Reply to question "))
    return nativeFixtureTextResponse("Thanks. I'll continue with those choices.");
  if (/ask me/iu.test(request))
    return {
      stream: simulateReadableStream({
        chunks: [
          {
            type: "tool-call" as const,
            toolCallId: `ask_${crypto.randomUUID()}`,
            toolName: "question",
            input: JSON.stringify({
              questions: /one question/iu.test(request)
                ? fixtureQuestions.slice(0, 1)
                : fixtureQuestions,
            }),
          },
          {
            type: "finish" as const,
            finishReason: { unified: "tool-calls" as const, raw: "tool-calls" },
            usage: {
              inputTokens: { total: 0, noCache: 0, cacheRead: 0, cacheWrite: 0 },
              outputTokens: { total: 0, text: 0, reasoning: 0 },
            },
          },
        ],
      }),
    };
  return nativeFixtureTextResponse(
    /html preview/iu.test(request)
      ? "Here is this week's run summary.\n\n```html-preview-file\nhtml-preview/weekly-runs.html\n```\n\nThursday had the most runs."
      : "Fixture response.\n\nReady for the next message.",
  );
}

export const browserFixtureParticipant = {
  username: "participant",
  password: "native-participant-password",
};

export type BrowserFixtureClerkAuth = {
  secretKey: string;
  publishableKey: string;
  issuer: string;
  ownerProviderUserId: string;
  oauthClientId?: string;
};

/** A card the agent posted during its own turn, which folds into that turn above a long reply. */
function seedFoldedWorkflowCard(store: NativeStore, workflows: DurableWorkflowStore, now: number) {
  const thread = store
    .createThread("owner", { commandId: "browser-folded", title: "Agent started a workflow" })
    .unwrap();
  const input = store
    .acceptInput("owner", {
      threadId: thread.id,
      commandId: "browser-folded-input",
      historyGeneration: 0,
      mode: "prompt",
      text: "Run the release checks",
      attachmentIds: [],
      skillIds: [],
    })
    .unwrap();
  store.settleInput(input.inputId, "admitted").unwrap();
  store.markInputCompleted(input.inputId).unwrap();
  const startedAt = now - 300_000;
  const run = seedNativeWorkflowRun(workflows, {
    id: "browser-folded",
    name: "release-checks",
    state: "running",
    threadId: thread.id,
    createdAt: startedAt,
    completed: 1,
    total: 4,
  });
  store.setWorkflowActive(thread.id, run.runId, true);
  store
    .postMessage("owner", thread.id, {
      id: "browser-folded-card",
      role: "assistant",
      metadata: { createdAt: startedAt + 1_000 },
      parts: [
        {
          type: "data-workflow",
          id: "workflow_browser-folded-card",
          data: {
            name: "release-checks",
            description: "Run the release checklist.",
            status: "running",
            startedAt,
            progress: {
              completed: 1,
              queued: 3,
              active: 0,
              waiting: 0,
              failed: 0,
              cancelled: 0,
              total: 4,
            },
            phases: [],
            steps: [],
            agents: { used: 1, active: 0, queued: 3 },
            sensitive: false,
          },
        },
      ],
    })
    .unwrap();
  store
    .projectTurn(thread.id, 0, "browser-folded-reply", input.turnId!, (slot) =>
      Result.ok({
        slot: {
          ...slot,
          state: "complete" as const,
          startedAt,
          messages: [
            ...slot.messages,
            {
              id: "browser-folded-reply",
              role: "assistant" as const,
              metadata: { phase: "final" as const, createdAt: startedAt + 60_000 },
              parts: [
                {
                  type: "text" as const,
                  text: Array.from(
                    { length: 80 },
                    (_, index) => `Checklist note ${index + 1} for the running release checks.`,
                  ).join("\n\n"),
                },
              ],
            },
          ],
        },
        changes: [],
      }),
    )
    .unwrap();
  workflows.upsertSurfaceBinding({
    runId: run.runId,
    target: { platform: "native", channelId: thread.id, replyToMessageId: null },
    messageRef: { platform: "native", channelId: thread.id, messageId: "browser-folded-card" },
    lastRenderedSha256: null,
    lastError: null,
    retryCount: 0,
    nextAttemptAt: null,
    permanentFailure: null,
    createdAt: now,
    updatedAt: now,
  });
}

function seedBrowserWorkflowViews(store: NativeStore, workflows: DurableWorkflowStore) {
  const now = Date.now();
  const waiting = store
    .createThread("owner", { commandId: "browser-waiting", title: "Waiting on subagents" })
    .unwrap();
  const receipt = store
    .acceptInput("owner", {
      threadId: waiting.id,
      commandId: "browser-waiting-input",
      historyGeneration: 0,
      mode: "prompt",
      text: "Survey the three vendors",
      attachmentIds: [],
      skillIds: [],
    })
    .unwrap();
  store.settleInput(receipt.inputId, "admitted").unwrap();
  store.setActiveRun(waiting.id, 0, "browser-waiting-run").unwrap();
  store.setRunWaiting(waiting.id, "browser-waiting-run", true);

  const background = store
    .createThread("owner", { commandId: "browser-workflow", title: "Nightly dependency audit" })
    .unwrap();
  const running = seedNativeWorkflowRun(workflows, {
    id: "browser-running",
    name: "audit-routes",
    state: "running",
    threadId: background.id,
    createdAt: now - 84_000,
    completed: 3,
    total: 7,
  });
  store.setWorkflowActive(background.id, running.runId, true);
  const card = store
    .acceptInput("owner", {
      threadId: background.id,
      commandId: "browser-workflow-input",
      historyGeneration: 0,
      mode: "prompt",
      text: "Audit the routes",
      attachmentIds: [],
      skillIds: [],
    })
    .unwrap();
  store.settleInput(card.inputId, "admitted").unwrap();
  store.markInputCompleted(card.inputId).unwrap();
  store
    .postMessage("owner", background.id, {
      id: "browser-workflow-card",
      role: "assistant",
      parts: [
        {
          type: "data-workflow",
          id: "workflow_browser-workflow-card",
          data: {
            name: "audit-routes",
            description: "Audit routes for missing authentication coverage.",
            status: "running",
            startedAt: now - 84_000,
            progress: {
              completed: 3,
              queued: 3,
              active: 1,
              waiting: 0,
              failed: 0,
              cancelled: 0,
              total: 7,
            },
            phases: [],
            steps: [],
            agents: { used: 4, active: 1, queued: 3 },
            sensitive: false,
          },
        },
        {
          type: "data-actions",
          id: "actions_browser-workflow-card",
          data: {
            requestId: "browser-workflow-card",
            revision: 0,
            actions: [
              { actionId: "pause", label: "Pause", style: "secondary" },
              { actionId: "cancel", label: "Cancel", style: "danger" },
            ],
          },
        },
      ],
    })
    .unwrap();
  // Later turns push the card far above the end of the thread, as in a long conversation.
  for (let index = 0; index < 120; index += 1)
    store
      .postMessage("owner", background.id, {
        id: `browser-workflow-later-${index}`,
        role: "assistant",
        parts: [{ type: "text", text: `Later update ${index + 1}.` }],
      })
      .unwrap();
  store
    .postMessage("owner", background.id, {
      id: "browser-workflow-mentions",
      role: "assistant",
      metadata: { phase: "final" },
      parts: [
        {
          type: "text",
          text: [
            `The run ${running.runId} is still going, and \`${running.runId}\` is the same one.`,
            "An unknown id stays as text: wfrun:unknown-run.",
            "```text",
            running.runId,
            "```",
          ].join("\n\n"),
        },
      ],
    })
    .unwrap();
  workflows.upsertSurfaceBinding({
    runId: running.runId,
    target: { platform: "native", channelId: background.id, replyToMessageId: null },
    messageRef: {
      platform: "native",
      channelId: background.id,
      messageId: "browser-workflow-card",
    },
    lastRenderedSha256: null,
    lastError: null,
    retryCount: 0,
    nextAttemptAt: null,
    permanentFailure: null,
    createdAt: now,
    updatedAt: now,
  });
  seedFoldedWorkflowCard(store, workflows, now);
  seedNativeWorkflowRun(workflows, {
    id: "browser-discord",
    name: "release-review",
    state: "paused",
    platform: "discord",
    createdAt: now - 3_600_000,
    completed: 2,
    total: 4,
  });
  seedNativeWorkflowRun(workflows, {
    id: "browser-failed",
    name: "nightly-backup",
    state: "failed",
    createdAt: now - 7_200_000,
    completed: 1,
    total: 3,
  });
  seedNativeWorkflowRun(workflows, {
    id: "browser-done",
    name: "refresh-catalog",
    state: "succeeded",
    threadId: background.id,
    createdAt: now - 10_800_000,
    completed: 2,
    total: 2,
  });
}

/** Enough ended runs to exercise board paging, search, and long results in the dev server. */
function seedBrowserWorkflowHistory(workflows: DurableWorkflowStore) {
  const now = Date.now();
  const report = Array.from(
    { length: 60 },
    (_, section) =>
      `#### ${section + 1}. Check the route\n\n- **Priority:** P${section % 3}\n- **Evidence:** The handler reads the session before the owner role.\n`,
  ).join("\n");
  for (let index = 0; index < 120; index += 1)
    seedNativeWorkflowRun(workflows, {
      id: `browser-history-${index}`,
      name: `${index % 2 ? "nightly-audit" : "refresh-index"}-${index}`,
      state: index % 10 === 9 ? "cancelled" : "succeeded",
      platform: "discord",
      createdAt: now - 14_400_000 - index * 60_000,
      completed: 2,
      total: 2,
      result:
        index % 3
          ? `Checked ${index} routes. All clear.`
          : { routes: index, report: report.slice(0, 16_000) },
    });
  for (let index = 0; index < 45; index += 1)
    seedNativeWorkflowRun(workflows, {
      id: `browser-history-failed-${index}`,
      name: `nightly-backup-${index}`,
      state: "failed",
      platform: "discord",
      createdAt: now - 14_400_000 - index * 90_000,
      completed: 1,
      total: 3,
      detail:
        index % 4
          ? "The route service returned an error."
          : Array.from({ length: 80 }, (_, frame) => `at frame${frame} (runtime.ts:${frame})`).join(
              "\n",
            ),
    });
}

/** A finished subagent that took two follow-ups in its session, beside a separate agent. */
function seedBrowserAgentFollowUps(
  store: NativeStore,
  workflows: DurableWorkflowStore,
  transcripts: SqliteTranscriptStore,
) {
  const thread = store
    .createThread("owner", { commandId: "browser-agent-follow-ups", title: "Agent follow-ups" })
    .unwrap();
  const receipt = store
    .acceptInput("owner", {
      threadId: thread.id,
      commandId: "browser-agent-follow-ups-input",
      historyGeneration: 0,
      mode: "prompt",
      text: "Check that the agent remembers across follow-ups.",
      attachmentIds: [],
      skillIds: [],
    })
    .unwrap();
  store.settleInput(receipt.inputId, "admitted").unwrap();
  store.markInputCompleted(receipt.inputId).unwrap();
  const exchanges = [
    [
      "Remember the token ORCHID-739 and the value 17. Reply only 'Baseline ready.'",
      "Baseline ready.",
    ],
    ["Reply with the token and the value plus 6.", "ORCHID-739 23"],
    ["Reply with the token and the value plus 10.", "ORCHID-739 27"],
  ] as const;
  const title = "Orchestrate follow-up configuration smoke test with a long title";
  const history: StoredMessageV1[] = [];
  // A long command result, which the panel loads only when its row opens.
  const work: StoredMessageV1[] = [
    {
      role: "assistant",
      content: [
        {
          type: "tool-call",
          toolCallId: "browser-follow-up-env",
          toolName: "bash",
          input: { command: "env | sort" },
        },
      ],
    },
    {
      role: "tool",
      content: [
        {
          type: "tool-result",
          toolCallId: "browser-follow-up-env",
          toolName: "bash",
          output: {
            type: "text",
            value: Array.from({ length: 40 }, (_, line) => `SETTING_${line}=value-${line}`).join(
              "\n",
            ),
          },
        },
      ],
    },
  ];
  const runs = exchanges.map(([prompt, reply], index) => {
    const child = seedNativeSubagent(store, workflows, thread.id, {
      id: `browser-follow-up-${index}`,
      childSessionId: "child-session-browser-follow-up",
      title,
    });
    history.push({ role: "user", content: prompt }, ...(index === 0 ? work : []), {
      role: "assistant",
      content: reply,
    });
    transcripts
      .saveRequestTranscript({
        requestId: child.requestId,
        sessionId: child.sessionId,
        requestClient: "native",
        messages: [...history],
      })
      .unwrap();
    return child;
  });
  const other = seedNativeSubagent(store, workflows, thread.id, {
    id: "browser-follow-up-other",
    title: "Summarize the release notes",
  });
  transcripts
    .saveRequestTranscript({
      requestId: other.requestId,
      sessionId: other.sessionId,
      requestClient: "native",
      messages: [
        { role: "user", content: "Summarize the release notes." },
        { role: "assistant", content: "The release adds provider options for agents." },
      ],
    })
    .unwrap();
  const children = [...runs, other];
  for (const child of children)
    workflows.transitionRun({
      runId: child.run.runId,
      from: "running",
      to: "succeeded",
      now: Date.now(),
    });
  store
    .appendMessage(thread.id, 0, receipt.turnId!, {
      id: "browser_agent_follow_ups",
      role: "assistant",
      parts: children.map((child) => ({
        type: "data-activity" as const,
        id: createHash("sha256").update(child.parentToolCallId).digest("hex").slice(0, 24),
        data: { kind: "tool" as const, label: "subagent_delegate", state: "complete" as const },
      })),
    })
    .unwrap();
  store
    .projectTurn(thread.id, 0, "browser_agent_follow_ups_complete", receipt.turnId!, (slot) =>
      Result.ok({
        slot: { ...slot, state: "complete" },
        changes: [
          { kind: "turn-state", turnId: slot.turnId, position: slot.position, state: "complete" },
        ],
      }),
    )
    .unwrap();
  return thread.id;
}

/** Representative config files so the Settings forms have values to show. */
const BROWSER_FIXTURE_CONFIG_FILES = {
  core: [
    "# yaml-language-server: $schema=./.schemas/core-config.schema.json",
    "configVersion: 3",
    "basePrompt: You are Lilac.",
    "models:",
    "  main:",
    "    model: openai/gpt-5.4 # primary",
    "    reasoning: medium",
    "    fallback: [anthropic/claude-sonnet-4.6]",
    "  fast:",
    "    model: openai/gpt-5.4-mini",
    "  def:",
    "    writer:",
    "      model: anthropic/claude-opus-4.6",
    "      comment: Long-form drafts and edits.",
    "  catalog:",
    "    providers: { openai: enabled, groq: disabled }",
    "  rules:",
    '    - match: "openai/gpt-5*"',
    "      reasoning: medium",
    "      options: { response_commentary: true }",
    '    - match: "anthropic/*"',
    "      unset: [anthropic.thinking]",
    "surface:",
    "  discord:",
    "    botName: lilac",
    '    statusMessage: "Answering questions in #ops and drafting release notes for the next deploy window"',
    '    allowedGuildIds: ["123456789012345678"]',
    '    allowedChannelIds: ["223456789012345678"]',
    "  router:",
    "    defaultMode: mention",
    "    sessionModes:",
    '      "223456789012345678":',
    "        mode: active",
    "agent:",
    "  subagents:",
    "    delegatePromptOverlay: |-",
    "      ## Model routing",
    "",
    "      Prefer the fast model for lookups and summaries.",
    "      Use `writer` for long-form drafts.",
    "entity:",
    "  sessions:",
    "    discord:",
    '      ops: "223456789012345678"',
    "conversation:",
    "  thread:",
    "    summarization:",
    "      enabled: true",
    "tools:",
    "  output:",
    "    artifactTtl: 3d",
    "",
  ].join("\n"),
  mcp: [
    "configVersion: 1",
    "servers:",
    "  github:",
    "    transport: http",
    "    url: https://api.githubcopilot.com/mcp/",
    "    headers:",
    '      Authorization: { env: GITHUB_TOKEN, prefix: "Bearer " }',
    "  computer_use:",
    "    transport: http",
    "    url: http://computer-use-gateway:8080/mcp/sessions/default/streamable",
    "    description: On-demand, sandboxed, and session-scoped desktops for GUI tasks.",
    "    headers:",
    "      Authorization: { file: /data/secret/computer-use-auth.json, pointer: /token }",
    "  filesystem:",
    "    transport: stdio",
    "    command: npx",
    '    args: [-y, "@modelcontextprotocol/server-filesystem", /tmp]',
    "",
  ].join("\n"),
};

export async function startNativeBrowserFixture(
  mcpRegistry?: NativeRuntimeOptions["mcpRegistry"],
  options: { port?: number; webOrigins?: string[]; clerk?: BrowserFixtureClerkAuth } = {},
) {
  const port = options.port ?? Number(process.env.TEST_NATIVE_PORT ?? 8789);
  const clerk = options.clerk;
  let threads: ReturnType<typeof seedNativeBrowserFixture> | undefined;
  let fixtureDataDir = "";
  const simulated = mcpRegistry
    ? undefined
    : createFixtureMcp({ dataDir: () => fixtureDataDir, publicUrl: `http://127.0.0.1:${port}` });
  const voice = startFixtureVoice();
  const fixture = await createNativeIntegrationFixture({
    mcpRegistry: mcpRegistry ?? simulated?.registry,
    ...(simulated
      ? { mcpOAuth: simulated.mcpOAuth, mcpOAuthCallback: simulated.mcpOAuthCallback }
      : {}),
    // Prompts that mention an HTML preview get a reply with a saved chart page.
    model: new MockLanguageModelV4({ modelId: "native-fixture", doStream: fixtureStream }),
    questions: true,
    port,
    configFiles: BROWSER_FIXTURE_CONFIG_FILES,
    allowedOrigins: [
      `http://127.0.0.1:${port}`,
      `http://localhost:${port}`,
      ...(options.webOrigins ?? ["http://127.0.0.1:5173", "http://localhost:5173"]),
    ],
    ...(clerk
      ? {
          installationSecrets: {
            clerkSecretKey: clerk.secretKey,
            clerkPublishableKey: clerk.publishableKey,
          },
          publishableKey: clerk.publishableKey,
        }
      : {
          password: process.env.TEST_NATIVE_PASSWORD ?? "native-fixture-password",
          additionalLocalUsers: [
            {
              userId: "participant",
              ...browserFixtureParticipant,
              sessionLifetimeSeconds: 60,
            },
          ],
        }),
    async prepare({ workspaceRoot, dataDir, config }) {
      fixtureDataDir = dataDir;
      threads = await restoreNativeBrowserSnapshot(dataDir);
      // Snapshot thread IDs repeat; a fresh cache scope prevents replaying an earlier dev session.
      config.surface.native.installationId = `native-browser-fixture-${crypto.randomUUID()}`;
      config.configVersion = 3;
      voice.configure(config);
      config.models.catalog = {
        providers: {
          openai: "enabled",
          codex: "enabled",
          "claude-code": "enabled",
          vercel: "enabled",
        },
      };
      if (clerk) {
        config.surface.native.publicUrl = `http://localhost:${port}`;
        config.surface.native.auth = {
          provider: "clerk",
          ownerId: "owner",
          ownerProviderUserId: clerk.ownerProviderUserId,
          clerkIssuer: clerk.issuer,
          ...(clerk.oauthClientId ? { clerkOAuthClientId: clerk.oauthClientId } : {}),
        };
      }
      await mkdir(path.join(workspaceRoot, "html-preview"), { recursive: true });
      await writeFile(path.join(workspaceRoot, "html-preview", "runner.svg"), HTML_PREVIEW_ICON);
      await writeFile(
        path.join(workspaceRoot, "html-preview", "weekly-runs.html"),
        HTML_PREVIEW_PAGE,
      );
      await writeFile(
        path.join(workspaceRoot, "example.md"),
        "# File viewer\n\n> [!NOTE]\n> Preview uses the chat renderer.\n\n```ts\nexport const ready = true;\n```\n",
      );
      await writeFile(
        path.join(workspaceRoot, "example.ts"),
        Array.from(
          { length: 180 },
          (_, index) =>
            `export const item${index + 1} = "A long line that wraps naturally in the narrow file viewer without stretching the panel.";`,
        ).join("\n"),
      );
      config.models.def["fixture-fast"] = {
        model: "openai/native-fixture-fast",
        comment: "Fast deterministic response",
      };
      config.models.def["fixture-deep"] = {
        model: "openai/native-fixture-deep",
        comment: "Alternate deterministic response",
      };
      config.models.main = { model: "fixture-fast" };
      for (const [name, description] of [
        ["review", "Review changes for correctness and missing tests"],
        ["explain", "Explain a module using a diagram and short examples"],
      ]) {
        const directory = path.join(workspaceRoot, ".agents", "skills", name!);
        await mkdir(directory, { recursive: true });
        await writeFile(
          path.join(directory, "SKILL.md"),
          `---\nname: ${name}\ndescription: ${description}\n---\n\nUse the supplied user request and report a concise result.\n`,
        );
      }
      const commandDirectory = path.join(dataDir, "cmds", "fixture-status");
      await mkdir(commandDirectory, { recursive: true });
      await writeFile(
        path.join(commandDirectory, "def.json"),
        JSON.stringify({
          name: "fixture-status",
          description: "Show deterministic browser fixture status",
          args: [],
        }),
      );
      await writeFile(
        path.join(commandDirectory, "index.ts"),
        'export function execute() { return { type: "text", value: "The isolated browser fixture is ready." }; }\n',
      );
    },
  }).catch((error: unknown) => {
    void voice.stop();
    throw error;
  });
  if (!threads) throw new Error("Browser fixture data was not seeded");
  await simulated?.registry.reload();
  seedBrowserWorkflowViews(fixture.store, fixture.workflows);
  seedBrowserWorkflowHistory(fixture.workflows);
  const seeded = {
    ...threads,
    agents: seedBrowserAgentFollowUps(fixture.store, fixture.workflows, fixture.transcript),
  };
  const links = Object.fromEntries(
    Object.entries(seeded)
      .filter((entry): entry is [string, string] => typeof entry[1] === "string")
      .map(([name, threadId]) => [name, `${fixture.url}?thread=${encodeURIComponent(threadId)}`]),
  );
  return {
    ...fixture,
    threads: seeded,
    links,
    close: async () => {
      await fixture.close();
      await voice.stop();
    },
  };
}

if (import.meta.main) {
  const fixture = await startNativeBrowserFixture();
  console.info(
    JSON.stringify(
      {
        kind: "native-browser-fixture-ready",
        url: fixture.url,
        username: fixture.username,
        links: fixture.links,
        historyTurns: fixture.threads.historyTurns,
      },
      null,
      2,
    ),
  );
  let closing = false;
  const close = () => {
    if (closing) return;
    closing = true;
    void fixture.close().then(() => process.exit(0));
  };
  process.once("SIGINT", close);
  process.once("SIGTERM", close);
}
