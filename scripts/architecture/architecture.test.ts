import path from "node:path";
import {
  appendFileSync,
  cpSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";

import { beforeAll, describe, expect, test } from "bun:test";

import type {
  ApprovedExceptionAdapter,
  ArchitectureManifest,
  ExceptionAdapter,
  OpenProtocolAdapter,
  PersistedCodecRegistration,
  ResultDecoderRegistration,
  SqliteTransactionAdapterRegistration,
  SqliteTransactionConsumerRegistration,
  ToolCodecRegistryRegistration,
  WorkspaceArchitecture,
} from "./manifest.ts";
import {
  ACTIVE_WORKSPACES,
  APPROVED_EXCEPTION_ADAPTER_CATALOG,
  architectureManifest,
  assertArchitectureManifestIntegrity,
  EXACT_REGISTRATION_ARCHITECTURE_RULES,
  FINAL_PACKAGE_WIDE_ARCHITECTURE_RULES,
} from "./manifest.ts";
import type { ArchitectureDiagnostic, ArchitectureRule } from "./model.ts";
import { buildAnalyzer, sourcesDigest } from "./build.ts";
import {
  type AnalysisOptions,
  analyzeWorkspaces,
  type WorkspaceAnalysis,
  type WorkspaceOutcome,
} from "./native.ts";
import { checkArchitecture, planWorkspaceAnalyses, reportOutcomes } from "./runner.ts";
import { workspaceRunnerFixtureManifest } from "./fixtures/workspace-runner/manifest.ts";
import {
  assertWorkspaceInventoryMatches,
  compareWorkspaceInventory,
} from "./workspace-inventory.ts";

const REPOSITORY_ROOT = path.resolve(import.meta.dir, "../..");
const FIXTURE_ROOT = path.join(import.meta.dir, "fixtures/stage0");
const FIXTURE_TSCONFIG = "scripts/architecture/fixtures/stage0/tsconfig.json";
const PERMANENT_RULE_ZONES = Object.fromEntries(
  FINAL_PACKAGE_WIDE_ARCHITECTURE_RULES.map((rule) => [rule, [{ include: "**" }]]),
);

const BASE_WORKSPACE = {
  name: "fixture",
  packageName: "architecture-fixture",
  root: "scripts/architecture/fixtures/stage0",
  tsconfig: FIXTURE_TSCONFIG,
  ruleZones: {},
  boundaryDecoders: [],
  opaqueUnknown: [],
  capabilityPredicates: [],
  exceptionAdapters: [],
  openProtocolAdapters: [],
  panicSites: [],
  compatibilityOutputs: [],
  structuredLoggers: [],
  taggedErrorFormatters: [],
  operationalResultApis: [],
  eventCodecRegistries: [],
  toolCodecRegistries: [],
  resultDecoders: [],
  unknownFreeModules: [],
  persistedCodecs: [],
  persistedStoreConsumers: [],
  sqliteTransactionAdapters: [],
  sqliteTransactionConsumers: [],
  rawEventMessageBoundaries: [],
  eventDeliveryApis: [],
  eventDeliveryConsumers: [],
} as const satisfies WorkspaceArchitecture;

const REAL_LIBRARIES_WORKSPACE = {
  ...BASE_WORKSPACE,
  packageName: "architecture-real-libraries",
  root: "scripts/architecture/fixtures/real-libraries",
  tsconfig: "scripts/architecture/fixtures/real-libraries/tsconfig.json",
} as const satisfies WorkspaceArchitecture;

beforeAll(buildAnalyzer, 600_000);

let nextBatch:
  | {
      readonly analyses: WorkspaceAnalysis[];
      readonly outcomes: Promise<readonly WorkspaceOutcome[]>;
    }
  | undefined;

/**
 * Concurrent tests that ask in the same turn of the event loop share one analyzer process. It judges each
 * workspace on a thread of its own, as the test of a whole manifest below proves.
 */
async function judgeInRepository(
  analysis: WorkspaceAnalysis,
): Promise<WorkspaceOutcome | undefined> {
  if (!nextBatch) {
    const analyses: WorkspaceAnalysis[] = [];
    const { promise: turnEnded, resolve: endTurn } = Promise.withResolvers<void>();
    setImmediate(endTurn);
    const outcomes = turnEnded.then(() => {
      nextBatch = undefined;
      return analyzeWorkspaces(REPOSITORY_ROOT, analyses);
    });
    nextBatch = { analyses, outcomes };
  }
  const { analyses, outcomes } = nextBatch;
  const index = analyses.push(analysis) - 1;
  return (await outcomes)[index];
}

async function analyze(
  workspace: WorkspaceArchitecture,
  {
    repositoryRoot = REPOSITORY_ROOT,
    analysis = {},
    ...options
  }: AnalysisOptions & {
    readonly repositoryRoot?: string;
    readonly analysis?: Partial<WorkspaceAnalysis>;
  } = {},
): Promise<readonly ArchitectureDiagnostic[]> {
  const { packageName } = workspace;
  const request = {
    workspace,
    packageRoots: [{ packageName, root: path.resolve(repositoryRoot, workspace.root) }],
    eventDeliveryApiPackages: workspace.eventDeliveryConsumers.map(({ apiPackage }) => apiPackage),
    persistence: {
      persistedCodecs: workspace.persistedCodecs.map(({ identity }) => ({
        packageName,
        identity,
      })),
      sqliteTransactionAdapters: workspace.sqliteTransactionConsumers.map(({ adapter }) => ({
        packageName: adapter.package ?? packageName,
        identity: adapter,
      })),
      scanAllProductionModules: false,
    },
    approvedExceptionAdapters: APPROVED_EXCEPTION_ADAPTER_CATALOG,
    signalHosts: [],
    ...analysis,
  } satisfies WorkspaceAnalysis;
  const shareable = repositoryRoot === REPOSITORY_ROOT && Object.keys(options).length === 0;
  const outcome = shareable
    ? await judgeInRepository(request)
    : (await analyzeWorkspaces(repositoryRoot, [request], options))[0];
  if (!outcome) throw new Error("The analyzer gave no outcome.");
  if ("error" in outcome) throw new Error(outcome.error);
  return outcome.findings;
}

async function withProgramFixture<T>(
  files: Readonly<Record<string, string>>,
  run: (fixture: {
    readonly repositoryRoot: string;
    readonly workspaceRoot: string;
    readonly workspace: WorkspaceArchitecture;
  }) => Promise<T>,
): Promise<T> {
  const repositoryRoot = mkdtempSync(path.join(tmpdir(), "lilac-architecture-program-"));
  const workspaceRoot = path.join(repositoryRoot, "workspace");
  const workspace = {
    ...BASE_WORKSPACE,
    name: "program-fixture",
    packageName: "architecture-program-fixture",
    root: "workspace",
    tsconfig: "workspace/tsconfig.json",
  } satisfies WorkspaceArchitecture;
  try {
    for (const [relativePath, content] of Object.entries({
      "tsconfig.json": JSON.stringify({
        compilerOptions: {
          strict: true,
          target: "ESNext",
          module: "Preserve",
          moduleResolution: "bundler",
          noEmit: true,
          lib: ["ESNext"],
        },
        include: ["**/*.ts"],
      }),
      ...files,
    })) {
      const fileName = path.join(workspaceRoot, relativePath);
      mkdirSync(path.dirname(fileName), { recursive: true });
      writeFileSync(fileName, content);
    }
    return await run({ repositoryRoot, workspaceRoot, workspace });
  } finally {
    rmSync(repositoryRoot, { recursive: true, force: true });
  }
}

function programFindings(
  rule: ArchitectureRule,
  files: Readonly<Record<string, string>>,
): Promise<readonly ArchitectureDiagnostic[]> {
  return withProgramFixture(files, ({ repositoryRoot, workspace }) =>
    analyze({ ...workspace, ruleZones: { [rule]: [{ include: "**" }] } }, { repositoryRoot }),
  );
}

describe.concurrent("deprecated API references", () => {
  test("rejects dependency aliases, deprecated overloads, types, and property references", async () => {
    const usage = [
      'import { old as renamed, overloaded, type OldType, type Options } from "old-api";',
      "renamed();",
      'overloaded("legacy");',
      "overloaded(1);",
      "declare const options: Options;",
      "options.old;",
      'options["old"];',
      "const { old: legacy } = options;",
      "export type Alias = OldType;",
      "options.current;",
      "export const unrelated = { old: 1 }.old;",
      "renamed();",
    ].join("\n");
    await withProgramFixture(
      {
        "node_modules/old-api/package.json": JSON.stringify({ types: "index.d.ts" }),
        "node_modules/old-api/index.d.ts": [
          "/** @deprecated Use modern instead. */",
          "export declare function old(): void;",
          "/** @deprecated Pass a number instead. */",
          "export declare function overloaded(value: string): void;",
          "export declare function overloaded(value: number): void;",
          "/** @deprecated Use NewType instead. */",
          "export type OldType = string;",
          "export interface Options {",
          "  /** @deprecated Use current instead. */",
          "  old: string;",
          "  current: string;",
          "}",
        ].join("\n"),
        "usage.ts": usage,
        "ignored.test.ts": 'import { old } from "old-api"; old();',
        "vendor/ignored.ts": 'import { old } from "old-api"; old();',
        "declaration.ts": "/** @deprecated Use modern instead. */\nexport const old = 1;",
      },
      async ({ repositoryRoot, workspaceRoot, workspace }) => {
        const enabled = {
          ...workspace,
          ruleZones: { "architecture/no-deprecated": [{ include: "**" }] },
        } satisfies WorkspaceArchitecture;
        const findings = await analyze(enabled, { repositoryRoot });
        const lines = findings.map((finding) => finding.location?.line);
        expect(lines).toContain(2);
        expect(lines).toContain(3);
        expect(lines).toContain(6);
        expect(lines).toContain(7);
        expect(lines).toContain(8);
        expect(lines).toContain(9);
        expect(lines).toContain(12);
        expect(lines).not.toContain(4);
        expect(lines).not.toContain(10);
        expect(lines).not.toContain(11);
        expect(findings.every((finding) => finding.location?.file === "usage.ts")).toBe(true);
        expect(findings.every((finding) => finding.severity === "error")).toBe(true);
        expect(new Set(findings.map((finding) => finding.fingerprint)).size).toBe(findings.length);
        expect(findings.find((finding) => finding.location?.line === 3)?.suggestion).toBe(
          "Pass a number instead.",
        );
        expect(findings.find((finding) => finding.location?.line === 2)?.suggestion).toBe(
          "Use modern instead.",
        );
        expect(await analyze(workspace, { repositoryRoot })).toEqual([]);
      },
    );
  });

  test("ignores a supplied deprecated property but rejects a deprecated shorthand value", async () => {
    const findings = await programFindings("architecture/no-deprecated", {
      "node_modules/old-api/package.json": JSON.stringify({ types: "index.d.ts" }),
      "node_modules/old-api/index.d.ts": [
        "/** @deprecated Use modern instead. */",
        "export declare const legacy: string;",
        "export interface Options {",
        "  /** @deprecated Use current instead. */",
        "  old?: string;",
        "  legacy?: string;",
        "}",
      ].join("\n"),
      "usage.ts": [
        'import { legacy, type Options } from "old-api";',
        'export const supplied: Options = { old: "value" };',
        "export const shorthand: Options = { legacy };",
      ].join("\n"),
    });
    const lines = findings.map((finding) => finding.location?.line);
    expect(lines).not.toContain(2);
    expect(lines).toContain(3);
  });
});

function fixtureExceptionSyntaxKinds(
  direction: ExceptionAdapter["direction"],
): ApprovedExceptionAdapter["syntaxKinds"] {
  switch (direction) {
    case "signal-host":
      return ["throw-statement", "host-rejection-call", "registered-host-signal-call"];
    case "observe-panic":
      return ["panic-observation"];
  }
}

function fixtureExceptionRelationship(
  adapter: ExceptionAdapter,
): ApprovedExceptionAdapter["relationship"] {
  if (adapter.externalApi.package === "global" || adapter.externalApi.package === "Intl") {
    return "language-runtime";
  }
  if (adapter.externalApi.package === "better-result") return "panic-brand";
  if (adapter.direction === "signal-host" && adapter.category === "result-to-framework") {
    return "host-contract";
  }
  return "external-package";
}

function fixtureExceptionApproval(
  adapter: ExceptionAdapter,
  workspace: string = BASE_WORKSPACE.name,
): ApprovedExceptionAdapter {
  return {
    workspace,
    callable: adapter.identity,
    category: adapter.category,
    externalApi: adapter.externalApi,
    mode: adapter.direction,
    syntaxKinds: fixtureExceptionSyntaxKinds(adapter.direction),
    relationship: fixtureExceptionRelationship(adapter),
    provenance: "workspace-reviewed-manifest",
    reason: adapter.reason,
  };
}

async function findingsFor(
  rule: ArchitectureRule,
  file: string,
  overrides: Partial<WorkspaceArchitecture> = {},
): Promise<readonly ArchitectureDiagnostic[]> {
  const workspace = {
    ...BASE_WORKSPACE,
    ...overrides,
    ruleZones: { [rule]: [{ include: file }] },
  } satisfies WorkspaceArchitecture;
  return analyze(workspace, {
    analysis: {
      approvedExceptionAdapters: workspace.exceptionAdapters.map((adapter) =>
        fixtureExceptionApproval(adapter),
      ),
    },
  });
}

function expectMentions(
  findings: readonly ArchitectureDiagnostic[],
  field: "identity" | "message",
  {
    present = [],
    absent = [],
  }: { readonly present?: readonly string[]; readonly absent?: readonly string[] },
): void {
  const isMentioned = (text: string) => findings.some((finding) => finding[field].includes(text));
  for (const text of present) expect(isMentioned(text), text).toBeTrue();
  for (const text of absent) expect(isMentioned(text), text).toBeFalse();
}

function expectOnlyFinding(
  findings: readonly ArchitectureDiagnostic[],
  ...messageParts: readonly string[]
): void {
  expect(findings).toHaveLength(1);
  for (const part of messageParts) expect(findings[0]?.message).toContain(part);
}

function findingsOf(
  findings: readonly ArchitectureDiagnostic[],
  rule: ArchitectureRule,
): readonly ArchitectureDiagnostic[] {
  return findings.filter((finding) => finding.rule === rule);
}

type AdapterFreeWorkspace = WorkspaceArchitecture & { readonly exceptionAdapters: readonly [] };

function expectValidManifest(workspace: AdapterFreeWorkspace): void {
  expect(() =>
    assertArchitectureManifestIntegrity({ version: 1, workspaces: [workspace] }),
  ).not.toThrow();
}

function expectManifestError(message: string, workspace: AdapterFreeWorkspace): void {
  expect(() =>
    assertArchitectureManifestIntegrity({ version: 1, workspaces: [workspace] }),
  ).toThrow(message);
}

function signalHostAdapter(
  module: string,
  exportName: string,
  reason: string,
  category: ExceptionAdapter["category"] = "compatibility",
): ExceptionAdapter {
  return {
    identity: { module, exportName },
    category,
    externalApi: { package: "global", exportName: "language host failure signal" },
    direction: "signal-host",
    reason,
  };
}

function openProtocolAdapter(
  exportName: string,
  overrides: Partial<OpenProtocolAdapter> = {},
): OpenProtocolAdapter {
  return {
    identity: { module: "unions.ts", exportName },
    externalProtocol: { package: "open-protocol-sdk", exportName: "ProtocolEvent" },
    protocolParameter: 0,
    fallbackVariant: { discriminant: "kind", value: "unsupported" },
    reason: "Fixture open protocol normalization boundary.",
    ...overrides,
  };
}

function openProtocolFindings(...openProtocolAdapters: readonly OpenProtocolAdapter[]) {
  return findingsFor("architecture/open-protocol-normalization", "unions.ts", {
    openProtocolAdapters,
  });
}

function fixtureCodecRegistry(exportName: string, catalogExportName = "validFixtureEvents") {
  return {
    identity: { module: "stage4-events.ts", exportName },
    catalog: { module: "stage4-events.ts", exportName: catalogExportName },
    catalogHelper: { module: "stage4-events.ts", exportName: "defineLilacEvents" },
    registryHelper: {
      module: "stage4-events.ts",
      exportName: "createLilacEventCodecRegistry",
    },
  };
}

function codecRegistryFindings(exportName: string, catalogExportName?: string) {
  return findingsFor("architecture/complete-event-codec-registry", "stage4-events.ts", {
    eventCodecRegistries: [fixtureCodecRegistry(exportName, catalogExportName)],
  });
}

function fixtureRawBoundary(exportName: string) {
  return {
    identity: { module: "stage4-events.ts", exportName },
    messageType: { package: "architecture-fixture", exportName: "Message" },
    handlerParameter: 0,
    messageParameter: 0,
    contextParameter: 1,
  };
}

function rawBoundaryFindings(exportName: string) {
  return findingsFor("architecture/raw-event-message-boundary", "stage4-events.ts", {
    rawEventMessageBoundaries: [fixtureRawBoundary(exportName)],
  });
}

function fixtureDeliveryApi(exportName: string, deliveryPolicy: string) {
  return {
    identity: { module: "stage4-events.ts", exportName },
    handlerParameter: 0,
    handlerMessageParameter: 0,
    handlerContextParameter: 1,
    deliveryPolicy: { module: "stage4-events.ts", exportName: deliveryPolicy },
    deliveryErrorParameter: 0,
  };
}

function fixtureToolCodecRegistry(exportName: string): ToolCodecRegistryRegistration {
  return {
    identity: { module: "stage5-tools.ts", exportName },
    aliases: [],
    canonicalTools: { module: "stage5-tools.ts", exportName: "canonicalTuiToolNames" },
  };
}

function toolRegistryFindings(
  exportName: string,
  overrides: Partial<ToolCodecRegistryRegistration> = {},
) {
  return findingsFor("architecture/complete-tool-codec-registry", "stage5-tools.ts", {
    toolCodecRegistries: [{ ...fixtureToolCodecRegistry(exportName), ...overrides }],
  });
}

function fixtureResultDecoder(exportName: string): ResultDecoderRegistration {
  return {
    identity: { module: "stage5-tools.ts", exportName },
    category: "projection",
    inputParameter: 0,
  };
}

describe.concurrent("boundary validation rules", () => {
  test("rejects stale, broad, and fabricated final exception registrations", async () => {
    const signalRegistration = (exportName: string) =>
      signalHostAdapter("stage7-boundary.ts", exportName, "Fixture host signal.");
    const verify = async (
      exportName: string,
      registration = signalRegistration(exportName),
    ): Promise<void> => {
      const workspace = {
        ...BASE_WORKSPACE,
        name: "packages/moved",
        exceptionAdapters: [registration],
      } satisfies WorkspaceArchitecture;
      await analyze(workspace, {
        analysis: {
          approvedExceptionAdapters: [fixtureExceptionApproval(registration, workspace.name)],
        },
        finalExceptionIdentities: {
          signals: [{ workspace: workspace.name, module: "stage7-boundary.ts", exportName }],
          reviewedPanics: [],
          fatalSignals: [],
        },
      });
    };

    await Promise.all([
      expect(verify("signalExceptionBoundary")).resolves.toBeUndefined(),
      expect(verify("ClassFieldExceptionBoundary.signal")).resolves.toBeUndefined(),
      expect(verify("missingExceptionBoundary")).rejects.toThrow(
        "does not resolve to production code",
      ),
      expect(verify("unrelatedExceptionBoundary")).rejects.toThrow(
        "has no recognizable externalApi or host relationship",
      ),
      expect(
        verify("signalExceptionBoundary", {
          ...signalRegistration("signalExceptionBoundary"),
          externalApi: { package: "global", exportName: "fabricated signal" },
        }),
      ).rejects.toThrow("has fabricated or mismatched signal-host metadata"),
    ]);
  });

  test("requires a registered callable that uses its external API to signal the host", async () => {
    const adapter = {
      identity: { module: "adapter.ts", exportName: "describeHost" },
      category: "compatibility" as const,
      externalApi: { package: "host-sdk", exportName: "host" },
      direction: "signal-host" as const,
      reason: "Fixture host signal.",
    };
    const files = {
      "node_modules/host-sdk/package.json": JSON.stringify({ types: "index.d.ts" }),
      "node_modules/host-sdk/index.d.ts": "export declare const host: string;",
      "adapter.ts": 'import { host } from "host-sdk";\nexport const describeHost = () => host;',
    };
    await withProgramFixture(files, async ({ repositoryRoot, workspace }) => {
      await expect(
        analyze(
          { ...workspace, exceptionAdapters: [adapter] },
          {
            repositoryRoot,
            analysis: {
              approvedExceptionAdapters: [fixtureExceptionApproval(adapter, workspace.name)],
            },
          },
        ),
      ).rejects.toThrow("has no smallest-callable signal-host relationship");
    });
  });

  test("recognizes a host signal that another workspace registers", async () => {
    const adapter = signalHostAdapter("relay.ts", "relayFailure", "Fixture host signal.");
    const files = {
      "relay.ts": [
        'import { failHost } from "../linked/signal";',
        "export function relayFailure(): void {",
        "  failHost();",
        "}",
      ].join("\n"),
      "../linked/signal.ts": 'export function failHost(): never { throw new Error("failed"); }',
    };
    await withProgramFixture(files, async ({ repositoryRoot, workspace }) => {
      const analyzeWith = (signalHosts: WorkspaceAnalysis["signalHosts"]) =>
        analyze(
          { ...workspace, exceptionAdapters: [adapter] },
          {
            repositoryRoot,
            analysis: {
              packageRoots: [
                {
                  packageName: workspace.packageName,
                  root: path.join(repositoryRoot, workspace.root),
                },
                { packageName: "@fixture/linked", root: path.join(repositoryRoot, "linked") },
              ],
              approvedExceptionAdapters: [fixtureExceptionApproval(adapter, workspace.name)],
              signalHosts,
            },
          },
        );
      const identity = { module: "signal.ts", exportName: "failHost" };

      await expect(analyzeWith([])).rejects.toThrow("Exception adapter");
      expect(await analyzeWith([{ packageName: "@fixture/linked", identity }])).toEqual([]);
    });
  });

  test("validates every exception adapter registration outside the Core catalogs", async () => {
    const registration = (exportName: string) =>
      signalHostAdapter("stage7-boundary.ts", exportName, "Fixture host signal.");
    const verify = async (adapter: ExceptionAdapter, approved = true): Promise<void> => {
      const workspaceName = "apps/tool-bridge";
      await analyze(
        { ...BASE_WORKSPACE, name: workspaceName, exceptionAdapters: [adapter] },
        {
          analysis: {
            approvedExceptionAdapters: approved
              ? [fixtureExceptionApproval(adapter, workspaceName)]
              : [],
          },
        },
      );
    };

    await Promise.all([
      expect(verify(registration("missingExceptionBoundary"))).rejects.toThrow(
        "does not resolve to production code",
      ),
      expect(verify(registration("unrelatedExceptionBoundary"))).rejects.toThrow(
        "has no recognizable externalApi or host relationship",
      ),
      expect(verify(registration("signalExceptionBoundary"), false)).rejects.toThrow(
        "is not an exact member of the approved global catalog",
      ),
      expect(
        verify({
          ...registration("signalExceptionBoundary"),
          externalApi: { package: "fixture-sdk", exportName: "operation" },
        }),
      ).rejects.toThrow("has no recognizable externalApi or host relationship"),
    ]);
  });

  function workspacesWithForged(adapter: ExceptionAdapter): readonly WorkspaceArchitecture[] {
    return architectureManifest.workspaces.map((workspace) =>
      workspace.name === "apps/tool-bridge"
        ? { ...workspace, exceptionAdapters: [...workspace.exceptionAdapters, adapter] }
        : workspace,
    );
  }

  test("rejects a non-Core generic adapter appended outside the approved global catalog", () => {
    const forgedAdapter = signalHostAdapter(
      "client.ts",
      "captureBridgeFailure",
      "Copied generic host signal metadata.",
    );
    const forgedManifest: ArchitectureManifest = {
      ...architectureManifest,
      workspaces: workspacesWithForged(forgedAdapter),
    };

    expect(() => assertArchitectureManifestIntegrity(forgedManifest)).toThrow(
      "is not an exact member of the approved global catalog",
    );
  });

  test("rejects copied generic adapter approval when the required digest is omitted", () => {
    const forgedAdapter = signalHostAdapter(
      "client.ts",
      "captureBridgeFailure",
      "Copied generic host signal metadata and approval.",
    );
    const forgedManifest = {
      version: architectureManifest.version,
      approvedExceptionAdapters: [
        ...architectureManifest.approvedExceptionAdapters,
        fixtureExceptionApproval(forgedAdapter, "apps/tool-bridge"),
      ],
      workspaces: workspacesWithForged(forgedAdapter),
    };

    expect(() =>
      // @ts-expect-error catalog and digest are an inseparable manifest contract
      assertArchitectureManifestIntegrity(forgedManifest),
    ).toThrow("must declare the approved global catalog and its exact digest");
  });

  test("rejects appended registration and approval when the catalog digest is stale", () => {
    const forgedAdapter = signalHostAdapter(
      "client.ts",
      "captureBridgeFailure",
      "Copied generic host signal metadata and approval with stale digest.",
    );
    const forgedManifest: ArchitectureManifest = {
      ...architectureManifest,
      approvedExceptionAdapters: [
        ...architectureManifest.approvedExceptionAdapters,
        fixtureExceptionApproval(forgedAdapter, "apps/tool-bridge"),
      ],
      workspaces: workspacesWithForged(forgedAdapter),
    };

    expect(() => assertArchitectureManifestIntegrity(forgedManifest)).toThrow(
      "Approved global exception adapter catalog digest mismatch",
    );
  });

  test("resolves imported schemas and aliases but permits registered decoder ownership", async () => {
    const findings = await findingsFor("architecture/no-unregistered-decoder", "**", {
      boundaryDecoders: [
        {
          identity: { module: "boundary.ts", exportName: "registeredDecode" },
          category: "request",
        },
      ],
    });
    expect(findings).toHaveLength(1);
    expect(findings[0]?.location?.line).toBe(18);
    expect(findings[0]?.suggestion).toContain("registered boundary decoder");
  });

  const registeredInterpreters = [
    "registeredCustomMember",
    "registeredCollectStrings",
    "registeredCollectReflect",
  ].map((exportName) => ({
    identity: { module: "stage7-boundary.ts", exportName },
    category: "request" as const,
  }));

  test("tracks unknown member reads to exact registered boundary interpreters", async () => {
    const findings = await findingsFor(
      "architecture/no-unknown-member-read",
      "stage7-boundary.ts",
      { boundaryDecoders: registeredInterpreters },
    );
    expectMentions(findings, "identity", {
      present: [
        "#readUnknownMember",
        "#destructureUnknownMember",
        "#decodeCustomMember",
        "#iterateUnknown",
        "#spreadUnknown",
        "#objectValuesUnknown",
        "#objectEntriesUnknown",
        "#objectSpreadUnknown",
        "#collectStrings",
        "#collectAliased",
        "#collectReflect",
        "#collectBound",
        "#collectObjectCallApply",
        "#collectReflectCall",
        "#collectReflectBound",
        "#collectCoercerApply",
        "#collectCoercerBound",
      ],
      absent: [
        "#registeredCollectStrings",
        "#collectTypedStrings",
        "#collectTypedEntries",
        "#collectTypedCoercions",
        "#collectTypedWrapperMatrix",
        "#registeredCollectReflect",
      ],
    });
    const expectOperations = (symbol: string, operations: readonly string[]): void => {
      const reads = findings.filter(({ identity }) => identity.includes(`#${symbol}`));
      expectMentions(reads, "message", {
        present: operations.map((operation) => `Operation ${operation}`),
      });
    };
    expectOperations("collectObjectCallApply", [
      "values.call(Object, value)",
      "values.apply(Object, [value])",
      "entries.call(Object, value)",
      "entries.apply(Object, [value])",
    ]);
    expectOperations("collectBound", ["values(value)", "entries(value)", "stringify(item)"]);
    expectOperations("collectReflectCall", [
      'get.call(Reflect, value, "id")',
      'get.apply(Reflect, [value, "count"])',
      'has.apply(Reflect, [value, "label"])',
      'has.call(Reflect, value, "name")',
    ]);
    expectOperations("collectReflectBound", ['get(value, "id")', 'has(value, "label")']);
    expectOperations("collectCoercerApply", [
      'String.apply(undefined, [Reflect.get(value, "id")])',
      'Number.apply(undefined, [Reflect.get(value, "count")])',
      'Boolean.apply(undefined, [Reflect.get(value, "active")])',
    ]);
    expectOperations("collectReflectCall", [
      "String.call(undefined, reflectedId)",
      "Number.call(undefined, reflectedCount)",
      'Boolean.call(undefined, get.call(Reflect, value, "active"))',
    ]);
    expectOperations("collectCoercerBound", [
      'stringify(Reflect.get(value, "id"))',
      'toNumber(Reflect.get(value, "count"))',
      'toBoolean(Reflect.get(value, "active"))',
    ]);
  });

  test("requires exact provenance for custom decoders with unknown-bearing inputs", async () => {
    const findings = await findingsFor(
      "architecture/no-unregistered-custom-decoder",
      "stage7-boundary.ts",
      { boundaryDecoders: registeredInterpreters },
    );
    expect(findings.map(({ identity }) => identity)).toEqual([
      expect.stringContaining("#decodeCustomMember"),
      expect.stringContaining("#collectStrings"),
      expect.stringContaining("#collectAliased"),
      expect.stringContaining("#collectReflect"),
      expect.stringContaining("#collectBound"),
      expect.stringContaining("#collectObjectCallApply"),
      expect.stringContaining("#collectReflectCall"),
      expect.stringContaining("#collectReflectBound"),
      expect.stringContaining("#collectCoercerApply"),
      expect.stringContaining("#collectCoercerBound"),
    ]);
  });

  test("rejects domain unknown including z.input while allowing typed output and reasoned opaque utilities", async () => {
    const findings = await findingsFor("architecture/no-domain-unknown", "domain.ts", {
      opaqueUnknown: [
        {
          identity: { module: "domain.ts", exportName: "opaqueStringify" },
          reason: "This utility preserves an opaque value and only requests String coercion.",
        },
      ],
    });
    const names = findings.map((finding) => finding.message);
    expect(names.some((message) => message.includes("consumeUnknown"))).toBeFalse();
    expect(findings.some((finding) => finding.location?.line === 9)).toBeTrue();
    expect(findings.some((finding) => finding.location?.line === 13)).toBeTrue();
    expect(findings.some((finding) => finding.location?.line === 17)).toBeFalse();
    expect(findings.some((finding) => finding.location?.line === 21)).toBeFalse();
  });

  test("matches reasoned opaque interface methods without exempting their module", async () => {
    const findings = await findingsFor("architecture/no-domain-unknown", "domain.ts", {
      opaqueUnknown: [
        {
          identity: { module: "domain.ts", exportName: "OpaqueContract.accept" },
          reason: "Fixture interface method deliberately accepts an opaque extension value.",
        },
      ],
    });
    expect(findings.some((finding) => finding.location?.line === 51)).toBeFalse();
    expect(findings.some((finding) => finding.location?.line === 52)).toBeTrue();
  });

  test("matches reasoned opaque function-valued type properties exactly", async () => {
    const findings = await findingsFor("architecture/no-domain-unknown", "domain.ts", {
      opaqueUnknown: [
        {
          identity: { module: "domain.ts", exportName: "OpaqueFunctionContract.accept" },
          reason: "Fixture function property deliberately accepts an opaque extension value.",
        },
      ],
    });
    expect(findings.some((finding) => finding.location?.line === 56)).toBeFalse();
    expect(findings.some((finding) => finding.location?.line === 57)).toBeTrue();
  });

  test("fails for owners of unknown that no longer resolve to a callable", async () => {
    const identity = (exportName: string, module = "domain.ts") => ({ module, exportName });
    const reason = "Fixture registration.";
    const stale = analyze({
      ...BASE_WORKSPACE,
      boundaryDecoders: [
        { identity: identity("opaqueStringify"), category: "projection" },
        { identity: identity("removedDecoder"), category: "projection" },
        { identity: identity("opaqueStringify", "removed.ts"), category: "projection" },
      ],
      opaqueUnknown: [
        { identity: identity("OpaqueContract.accept"), reason },
        { identity: identity("OpaqueContract.removed"), reason },
      ],
      capabilityPredicates: [{ identity: identity("removedPredicate"), reason }],
    });
    await expect(stale).rejects.toThrow(
      [
        "Boundary decoder fixture/domain.ts#removedDecoder must resolve to a callable.",
        "Boundary decoder fixture/removed.ts#opaqueStringify must resolve to a callable.",
        "Opaque unknown fixture/domain.ts#OpaqueContract.removed must resolve to a callable.",
        "Capability predicate fixture/domain.ts#removedPredicate must resolve to a callable.",
      ].join("\n"),
    );
  });

  test("does not exempt unknown parameters through exception capture registrations", async () => {
    const findings = await findingsFor("architecture/no-domain-unknown", "exception-adapter.ts");
    expect(findings).toHaveLength(2);
    expectMentions(findings, "message", { present: ["error", "payload"] });
  });

  test("rejects only structured assertions whose resolved source is unknown", async () => {
    const findings = await findingsFor("architecture/no-unknown-assertion", "domain.ts");
    expect(findings).toHaveLength(1);
    expect(findings[0]?.location?.line).toBe(26);
  });

  test("handles overloads and callbacks and permits exact capability predicates", async () => {
    const findings = await findingsFor("architecture/no-rich-unknown-predicate", "domain.ts", {
      capabilityPredicates: [
        {
          identity: { module: "domain.ts", exportName: "isCapability" },
          reason: "Checks the exact optional protocol capability before adapter normalization.",
        },
      ],
    });
    expect(findings.map((finding) => finding.message)).toEqual([
      "Predicate isDomain promises a structured type from unknown.",
      "Predicate overloaded promises a structured type from unknown.",
      "Predicate filter.<callback@1> promises a structured type from unknown.",
    ]);
  });
});

describe.concurrent("failure flow rules", () => {
  test("resolves instance and aliased unsafe Result extraction", async () => {
    const findings = await findingsFor("architecture/no-production-unwrap", "result.ts");
    expect(findings).toHaveLength(4);
  });

  test("approves object capture intrinsically but rejects unbounded errors and exception channels", async () => {
    const signalAdapter = signalHostAdapter(
      "result.ts",
      "signalResultCaptureFailure",
      "Fixture host signal contract.",
      "result-to-framework",
    );
    const findings = await findingsFor("architecture/no-unmapped-result-capture", "result.ts", {
      exceptionAdapters: [signalAdapter],
    });
    expect(
      findings.filter(({ message }) => message.includes("exposes UnhandledException")),
    ).toHaveLength(2);
    expect(
      findings.filter(({ message }) => message.includes("explicitly throws, rejects, or signals")),
    ).toHaveLength(11);
    expectMentions(findings, "identity", {
      present: [
        "declaredUnresolvedCatchMapper",
        "importedUnresolvedCatchMapper",
        "directDeclaredUnresolvedCatchMapper",
        "directImportedUnresolvedCatchMapper",
        "localResultAliasUnknownBypass",
        "reassignedResultUnknownBypass",
        "transitiveReassignedCatchMapper",
        "dynamicOptionsCatchMapper",
      ],
      absent: [
        "mappedCaptureThroughArbitraryHelper",
        "nestedObjectCaptureInCatchMapper",
        "unrelatedRejectMethodCatchMapper",
      ],
    });
    expect(
      findings.filter(({ identity }) => identity.includes("nestedThrowingCaptureInCatchMapper")),
    ).toHaveLength(2);
  });

  test("grants unknown ownership only to direct immutable capture imports and mappers", async () => {
    const findings = await findingsFor("architecture/no-domain-unknown", "result.ts");
    expectMentions(findings, "identity", {
      present: [
        "fakeResultUnknownBypass",
        "unrelatedUnknownInCaptureScope",
        "classifyUnrelatedClosedWrapper",
        "ancestorCaptureDoesNotOwnUnknown",
        "classifyMixedCapturedCause",
        "classifyMixedCapturedComposite",
        "locallyAliasedCapturedCauseMapper",
        "reassignedCapturedCauseMapper",
        "localResultAliasUnknownBypass",
        "reassignedResultUnknownBypass",
        "classifyConditionallyAssignedCause",
        "classifyMultiplyAssignedCause",
        "classifyCompoundAssignedCause",
        "classifyDestructuringAssignedCause",
      ],
      absent: [
        "mappedUnknownCapture",
        "importAliasedCapture",
        "namedCapturedCauseMapper",
        "classifyCapturedCause",
        "classifyCapturedMapError",
      ],
    });
    expect(
      findings.filter(({ identity }) => identity.includes("classifyInlineCapturedThunk")),
    ).toEqual([]);
  });

  test("rejects indirect mutation of a direct better-result import binding", async () => {
    const domainFindings = await findingsFor(
      "architecture/no-domain-unknown",
      "result-mutation.ts",
    );
    expect(
      domainFindings.some(({ identity }) => identity.includes("mutatedImportedResultCapture")),
    ).toBeTrue();
    const captureFindings = await findingsFor(
      "architecture/no-unmapped-result-capture",
      "result-mutation.ts",
    );
    expectOnlyFinding(captureFindings, "direct immutable better-result import");
  });

  test("follows closed captured output through immediate match, helper, and thunk classification", async () => {
    const findings = await findingsFor("architecture/no-unknown-member-read", "result.ts");
    expectMentions(findings, "identity", {
      present: [
        "mappedCaptureThroughUnrelatedProjection",
        "classifyUnrelatedClosedWrapper",
        "ancestorCaptureDoesNotOwnUnknown",
      ],
      absent: [
        "mappedCaptureThroughProjectionHelper",
        "mappedCaptureOutcomeRead",
        "classifyNamedCapturedWrapperOutside",
        "classifyCapturedMapError",
      ],
    });
    expect(
      findings.filter(({ identity }) => identity.includes("classifyInlineCapturedThunk")),
    ).toEqual([]);
  });

  test("does not let signal registrations authorize unknown interpretation", async () => {
    const signalAdapter = signalHostAdapter(
      "signal-unknown.ts",
      "signalUnknown",
      "Fixture signal contract.",
      "result-to-framework",
    );
    const findings = await findingsFor("architecture/no-domain-unknown", "signal-unknown.ts", {
      exceptionAdapters: [signalAdapter],
    });
    expect(findings).toHaveLength(1);
  });

  test("requires exact Panic observation instead of text or panic-like helper names", async () => {
    const observer = (exportName: string) => ({
      identity: { module: "stage7-boundary.ts", exportName },
      category: "defect-supervisor" as const,
      externalApi: { package: "better-result", exportName: "Panic.is" },
      direction: "observe-panic" as const,
      reason: "Fixture exact Panic observer.",
    });
    const verify = async (exportName: string): Promise<void> => {
      const adapter = observer(exportName);
      await analyze(
        { ...BASE_WORKSPACE, exceptionAdapters: [adapter] },
        { analysis: { approvedExceptionAdapters: [fixtureExceptionApproval(adapter)] } },
      );
    };

    await Promise.all([
      expect(verify("exactPanicObserver")).resolves.toBeUndefined(),
      ...[
        "stringOnlyPanicObserver",
        "staleNamedPanicObserver",
        "unrelatedPanicObserver",
        "discardedPanicObserver",
        "negatedPanicObserver",
        "mixedControlPanicObserver",
        "commonRootDifferentCauseObserver",
        "elseBranchPanicObserver",
        "partialBranchPanicObserver",
      ].map((exportName) =>
        expect(verify(exportName)).rejects.toThrow(
          "has no recognizable externalApi or host relationship",
        ),
      ),
    ]);
  });

  test("registers Panic by movement-tolerant exact callsite fingerprint", async () => {
    const initial = await findingsFor("architecture/registered-panic-site", "result.ts");
    expect(initial).toHaveLength(2);
    const findings = await findingsFor("architecture/registered-panic-site", "result.ts", {
      panicSites: [
        {
          fingerprint: initial[0]?.fingerprint ?? "missing",
          reason: "The fixture proves exact hard-invariant registration.",
        },
      ],
    });
    expect(findings).toHaveLength(1);
    expect(findings[0]?.fingerprint).not.toBe(initial[0]?.fingerprint);
  });

  test("uses resolved Result and TaggedError types only at registered outputs", async () => {
    const findings = await findingsFor("architecture/no-result-wire-leak", "result.ts", {
      compatibilityOutputs: [
        {
          sink: { kind: "external", package: "wire-api", exportName: "send" },
          category: "worker",
          reason: "The worker wire contract predates better-result.",
        },
        {
          sink: { kind: "local", module: "result.ts", exportName: "localJsonResponse" },
          category: "http",
          reason: "The HTTP response shape predates better-result.",
        },
      ],
    });
    expect(findings).toHaveLength(4);
    expectMentions(findings, "message", { present: ["worker", "http"] });

    await expect(
      findingsFor("architecture/no-result-wire-leak", "result.ts", {
        compatibilityOutputs: [
          {
            sink: { kind: "local", module: "moved.ts", exportName: "localJsonResponse" },
            category: "http",
            reason: "The module moved without its registration.",
          },
        ],
      }),
    ).rejects.toThrow("Compatibility output fixture/moved.ts#localJsonResponse must resolve");
  });
});

describe.concurrent("Stage 2 union rules", () => {
  test("requires exhaustive project-owned switches across imports, aliases, discriminants, and generics", async () => {
    const findings = await findingsFor("architecture/closed-union-exhaustiveness", "unions.ts");
    expect(findings).toHaveLength(11);
    expectMentions(findings, "message", {
      present: ['missing "complete"', 'missing "deleted"', "uses a silent default"],
    });
    expect(findings.every((finding) => finding.suggestion.includes("never sink"))).toBeTrue();
    expectMentions(findings, "identity", {
      present: [
        "unrelatedNeverSink",
        "incompleteInferredSwitch",
        "incompleteInferredFunctionSwitch",
        "incompleteInferredObjectSwitch",
        "incompleteShorthandObjectSwitch",
      ],
      absent: [
        "thirdPartySwitch",
        "launderedThirdPartySwitch",
        "wrappedThirdPartySwitch",
        "exhaustiveWithNeverSink",
        "exhaustivePropertyWithNeverSink",
      ],
    });
  });

  test("follows imported maps and accepts checked imported and intermediate assignments", async () => {
    const findings = await findingsFor("architecture/closed-union-map-exhaustiveness", "unions.ts");
    expect(findings).toHaveLength(7);
    expect(findings.every((finding) => finding.message.includes("compiler-checked"))).toBeTrue();
    expect(findings.some((finding) => finding.location?.file === "union-types.ts")).toBeTrue();
    expect(findings.filter((finding) => finding.location?.file === "union-types.ts")).toHaveLength(
      2,
    );
  });

  test("deduplicates exhaustive map findings by source file and position", async () => {
    const findings = await analyze({
      ...BASE_WORKSPACE,
      ruleZones: {
        "architecture/closed-union-map-exhaustiveness": [
          { include: "map-a.ts" },
          { include: "map-b.ts" },
        ],
      },
    });
    expect(findings).toHaveLength(2);
    expect(findings.map((finding) => finding.location?.file).sort()).toEqual([
      "map-a.ts",
      "map-b.ts",
    ]);
  });

  test("checks unindexed nested map property assignments and preserves exhaustive contracts", async () => {
    const findings = await findingsFor(
      "architecture/closed-union-map-exhaustiveness",
      "nested-maps.ts",
    );
    expect(findings).toHaveLength(7);
    expect(findings.every((finding) => finding.location?.file === "nested-maps.ts")).toBeTrue();
    expect(findings.every((finding) => finding.message.includes("compiler-checked"))).toBeTrue();
  });

  test("validates exact external input, closed local output, and explicit open fallback", async () => {
    const genericProtocol = {
      externalProtocol: { package: "open-protocol-sdk", exportName: "GenericProtocolEvent" },
    };
    const [valid, missingFallback, wrongInput, aliasInput, genericInput, externalGenericOutput] =
      await Promise.all([
        openProtocolFindings(openProtocolAdapter("normalizeProtocolEvent")),
        openProtocolFindings(
          openProtocolAdapter("normalizeProtocolEvent"),
          openProtocolAdapter("normalizeWithoutExplicitFallback"),
        ),
        openProtocolFindings(
          openProtocolAdapter("normalizeProtocolEvent"),
          openProtocolAdapter("normalizeLocalValue"),
        ),
        openProtocolFindings(
          openProtocolAdapter("normalizeProtocolEvent"),
          openProtocolAdapter("normalizeAliasedProtocolEvent"),
        ),
        openProtocolFindings(
          openProtocolAdapter("normalizeProtocolEvent"),
          openProtocolAdapter("normalizeGenericProtocolEvent", genericProtocol),
        ),
        openProtocolFindings(
          openProtocolAdapter("normalizeProtocolEvent"),
          openProtocolAdapter("normalizeGenericProtocolEvent", genericProtocol),
          openProtocolAdapter("normalizeToExternalGenericVariants", genericProtocol),
        ),
      ]);
    expect(valid).toEqual([]);

    expectOnlyFinding(missingFallback, "never explicitly returns");

    expectOnlyFinding(wrongInput, "not the named external protocol");

    expect(aliasInput).toEqual([]);

    expect(genericInput).toEqual([]);

    expectOnlyFinding(
      externalGenericOutput,
      "return type is not a project-owned closed discriminated union",
    );

    await Promise.all(
      ["normalizeWrappedProtocolEvent", "normalizeUnionProtocolEvent"].map(async (exportName) => {
        const inexact = await openProtocolFindings(
          openProtocolAdapter("normalizeProtocolEvent"),
          openProtocolAdapter(exportName),
        );
        expectOnlyFinding(inexact, "not the named external protocol");
      }),
    );
  });

  test("rejects direct external protocol switching outside the exact adapter", async () => {
    const findings = await findingsFor(
      "architecture/open-protocol-normalization",
      "open-consumer.ts",
      {
        openProtocolAdapters: [openProtocolAdapter("normalizeProtocolEvent")],
      },
    );
    expect(findings).toHaveLength(4);
    expect(findings.every((finding) => finding.message.includes("switched directly"))).toBeTrue();
    expectMentions(findings, "identity", {
      present: [
        "consumeProtocolDirectly",
        "consumeAliasedProtocolDirectly",
        "consumeDestructuredProtocolDirectly",
        "consumePropertyAliasedProtocolDirectly",
      ],
    });
    expect(
      findings.every((finding) =>
        finding.suggestion.includes("exactly registered open-protocol adapter"),
      ),
    ).toBeTrue();
  });

  test("fails stale open-protocol registrations that do not resolve to a callable", async () => {
    await expect(
      openProtocolFindings(openProtocolAdapter("misspelledProtocolAdapter")),
    ).rejects.toThrow("must resolve to exactly one callable implementation; found 0");
  });

  test("requires nonempty unique open-protocol registrations", () => {
    const workspace = {
      ...BASE_WORKSPACE,
      ruleZones: {
        ...PERMANENT_RULE_ZONES,
        "architecture/open-protocol-normalization": [{ include: "unions.ts" }],
      },
      openProtocolAdapters: [openProtocolAdapter("normalizeProtocolEvent")],
    } satisfies WorkspaceArchitecture;
    expectValidManifest(workspace);
    expectManifestError("Duplicate open-protocol adapter registration", {
      ...workspace,
      openProtocolAdapters: [
        openProtocolAdapter("normalizeProtocolEvent"),
        openProtocolAdapter("normalizeProtocolEvent"),
      ],
    });
    expectManifestError("reason must be nonempty", {
      ...workspace,
      openProtocolAdapters: [openProtocolAdapter("normalizeProtocolEvent", { reason: "" })],
    });
    expectManifestError(
      "exact architecture/open-protocol-normalization zones must equal registered modules",
      {
        ...workspace,
        ruleZones: {
          ...PERMANENT_RULE_ZONES,
          "architecture/open-protocol-normalization": [{ include: "consumer.ts" }],
        },
      },
    );
    expectManifestError(
      "exact architecture/open-protocol-normalization zones must equal registered modules",
      {
        ...workspace,
        ruleZones: {
          ...PERMANENT_RULE_ZONES,
          "architecture/open-protocol-normalization": [{ include: "**" }],
        },
      },
    );
  });

  test("requires exact reasoned and exception-adapter registrations", () => {
    expectManifestError("must name an exact symbol", {
      ...BASE_WORKSPACE,
      ruleZones: PERMANENT_RULE_ZONES,
      opaqueUnknown: [
        { identity: { module: "domain.ts", exportName: "<module>" }, reason: "broad" },
      ],
    });
    expect(() =>
      assertArchitectureManifestIntegrity({
        version: 1,
        approvedExceptionAdapters: architectureManifest.approvedExceptionAdapters,
        approvedExceptionAdapterCatalogSha256:
          architectureManifest.approvedExceptionAdapterCatalogSha256,
        workspaces: [
          {
            ...BASE_WORKSPACE,
            ruleZones: PERMANENT_RULE_ZONES,
            exceptionAdapters: [
              {
                identity: { module: "adapter.ts", exportName: "signalFailure" },
                category: "result-to-framework",
                externalApi: { package: "fixture", exportName: "host failure contract" },
                direction: "signal-host",
                reason: "",
              },
            ],
          },
        ],
      }),
    ).toThrow("reason must be nonempty");
  });
});

describe.concurrent("Stage 4 event architecture rules", () => {
  test("checks event infrastructure identities and parameter indexes", () => {
    const registry = fixtureCodecRegistry("validFixtureEventCodecs");
    const validWorkspace = {
      ...BASE_WORKSPACE,
      ruleZones: {
        ...PERMANENT_RULE_ZONES,
        "architecture/complete-event-codec-registry": [{ include: "stage4-events.ts" }],
        "architecture/event-handler-result": [{ include: "stage4-events.ts" }],
        "architecture/event-delivery-policy-exhaustiveness": [{ include: "stage4-events.ts" }],
      },
      eventCodecRegistries: [registry],
      eventDeliveryApis: [
        fixtureDeliveryApi("FixtureDeliveryApi.good", "exhaustiveDeliveryPolicy"),
      ],
      operationalResultApis: [
        { module: "stage4-events.ts", exportName: "FixtureDeliveryApi.good" },
      ],
    } satisfies WorkspaceArchitecture;
    expectValidManifest(validWorkspace);

    expectManifestError("handlerParameter must be a nonnegative integer", {
      ...validWorkspace,
      ruleZones: {
        ...validWorkspace.ruleZones,
        "architecture/raw-event-message-boundary": [{ include: "stage4-events.ts" }],
      },
      rawEventMessageBoundaries: [
        { ...fixtureRawBoundary("RawFixtureBus.receiveGood"), handlerParameter: -1 },
      ],
    });
  });

  test("accepts an exact event catalog and derived codec registry", async () => {
    const complete = await codecRegistryFindings("validFixtureEventCodecs");

    expect(complete).toEqual([]);
  });

  test("rejects event catalog entries with missing metadata", async () => {
    const findings = await codecRegistryFindings(
      "missingMetadataFixtureEventCodecs",
      "missingMetadataFixtureEvents",
    );

    expectOnlyFinding(findings, "nonempty literal family");
  });

  test("rejects duplicate event wire types", async () => {
    const findings = await codecRegistryFindings(
      "duplicateWireTypeFixtureEventCodecs",
      "duplicateWireTypeFixtureEvents",
    );

    expectOnlyFinding(findings, "duplicate wire type fixture.duplicate");
  });

  test("rejects spread, computed, and nonliteral event catalog input", async () => {
    await Promise.all(
      (
        [
          ["spreadFixtureEventCodecs", "spreadFixtureEvents"],
          ["computedFixtureEventCodecs", "computedFixtureEvents"],
          ["nonliteralFixtureEventCodecs", "nonliteralFixtureEvents"],
          ["nonliteralMetadataFixtureEventCodecs", "nonliteralMetadataFixtureEvents"],
        ] as const
      ).map(async ([registry, catalog]) => {
        const findings = await codecRegistryFindings(registry, catalog);
        expect(findings).toHaveLength(1);
      }),
    );
  });

  test("rejects the reserved __proto__ catalog entry name", async () => {
    const findings = await codecRegistryFindings(
      "reservedNameFixtureEventCodecs",
      "reservedNameFixtureEvents",
    );

    expectOnlyFinding(findings, "catalog entry name __proto__ is reserved");
  });

  test("rejects a catalog built by the wrong helper symbol", async () => {
    const findings = await codecRegistryFindings(
      "wrongHelperFixtureEventCodecs",
      "wrongHelperFixtureEvents",
    );

    expectOnlyFinding(findings, "defineLilacEvents symbol");
  });

  test("rejects a catalog built by a same-named unregistered helper", async () => {
    const findings = await codecRegistryFindings(
      "sameNameImpostorFixtureEventCodecs",
      "sameNameImpostorFixtureEvents",
    );

    expectOnlyFinding(findings, "registered defineLilacEvents symbol");
  });

  test("rejects a registry projected from a different catalog symbol", async () => {
    const findings = await codecRegistryFindings(
      "mismatchedFixtureEventCodecs",
      "validFixtureEvents",
    );

    expectOnlyFinding(findings, "registered catalog symbol");
  });

  test("rejects a registry built by the wrong projection helper symbol", async () => {
    const findings = await codecRegistryFindings("wrongProjectionHelperFixtureEventCodecs");

    expectOnlyFinding(findings, "createLilacEventCodecRegistry symbol");
  });

  test("rejects a registry built by a same-named unregistered projection helper", async () => {
    const findings = await codecRegistryFindings("sameNameImpostorProjectionFixtureEventCodecs");

    expectOnlyFinding(findings, "registered createLilacEventCodecRegistry symbol");
  });

  test("requires raw receive handlers to expose Message<unknown> without specialization assertions", async () => {
    const [good, typed, asserted, generic, commit] = await Promise.all([
      rawBoundaryFindings("RawFixtureBus.receiveGood"),
      rawBoundaryFindings("RawFixtureBus.receiveTyped"),
      rawBoundaryFindings("RawFixtureBus.receiveWithAssertion"),
      rawBoundaryFindings("RawFixtureBus.receiveGeneric"),
      rawBoundaryFindings("RawFixtureBus.receiveWithCommit"),
    ]);

    expect(good).toEqual([]);
    expectOnlyFinding(typed, "Message<unknown>");
    expectOnlyFinding(asserted, "assertion");
    expect(generic.some((finding) => finding.message.includes("generic"))).toBe(true);
    expect(commit.some((finding) => finding.message.includes("context exposes commit"))).toBe(true);
  });

  test("rejects future legacy raw delivery aliases", async () => {
    const findings = await rawBoundaryFindings("LegacyRawFixtureBus.receiveGood");

    expectOnlyFinding(findings, "subscribeDelivery");
  });

  test("requires Result-returning handlers and removes handler-owned commit", async () => {
    const [good, bad] = await Promise.all([
      findingsFor("architecture/event-handler-result", "stage4-events.ts", {
        eventDeliveryApis: [
          fixtureDeliveryApi("FixtureDeliveryApi.good", "exhaustiveDeliveryPolicy"),
        ],
      }),
      findingsFor("architecture/event-handler-result", "stage4-events.ts", {
        eventDeliveryApis: [
          fixtureDeliveryApi("FixtureDeliveryApi.bad", "exhaustiveDeliveryPolicy"),
        ],
      }),
    ]);

    expect(good).toEqual([]);
    expectOnlyFinding(bad, "handler context exposes commit", "Promise<Result<void, E>>");
  });

  test("rejects future legacy delivery API aliases", async () => {
    const findings = await findingsFor("architecture/event-handler-result", "stage4-events.ts", {
      eventDeliveryApis: [
        fixtureDeliveryApi("LegacyFixtureDeliveryApi.good", "exhaustiveDeliveryPolicy"),
      ],
    });

    expectOnlyFinding(findings, "subscribeTopicResult");
  });

  test("fails closed for unregistered production Result consumers", async () => {
    const registered = {
      identity: { module: "stage4-events.ts", exportName: "registeredFixtureConsumer" },
      apiPackage: "architecture-fixture",
      operations: ["subscribeTopic"] as const,
    };
    const unregistered = {
      identity: { module: "stage4-events.ts", exportName: "unregisteredFixtureConsumer" },
      apiPackage: "architecture-fixture",
      operations: ["fetchTopic"] as const,
    };
    await expect(
      findingsFor("architecture/event-handler-result", "stage4-events.ts", {
        eventDeliveryConsumers: [registered, unregistered],
      }),
    ).resolves.toBeDefined();
    await expect(
      findingsFor("architecture/event-handler-result", "stage4-events.ts", {
        eventDeliveryConsumers: [registered],
      }),
    ).rejects.toThrow("Unregistered event delivery consumer");
  });

  test("scans workspaces with no local registrations for consumers of manifest APIs", async () => {
    const apiWorkspace = {
      ...BASE_WORKSPACE,
      name: "fixture-event-api",
      packageName: "fixture-event-api",
      root: "scripts/architecture/fixtures/stage4-event-api",
      tsconfig: "scripts/architecture/fixtures/stage4-event-api/tsconfig.json",
      ruleZones: {
        ...PERMANENT_RULE_ZONES,
        "architecture/event-handler-result": [{ include: "api.ts" }],
        "architecture/event-delivery-policy-exhaustiveness": [{ include: "api.ts" }],
      },
      eventDeliveryApis: [
        {
          identity: { module: "api.ts", exportName: "FixtureEventBus.subscribeTopic" },
          handlerParameter: 0,
          handlerMessageParameter: 0,
          handlerContextParameter: 1,
          deliveryPolicy: { module: "api.ts", exportName: "fixtureDeliveryPolicy" },
          deliveryErrorParameter: 0,
        },
      ],
      operationalResultApis: [{ module: "api.ts", exportName: "FixtureEventBus.subscribeTopic" }],
    } as const satisfies WorkspaceArchitecture;
    const consumerWorkspace = {
      ...BASE_WORKSPACE,
      name: "fixture-event-consumer",
      packageName: "fixture-event-consumer",
      root: "scripts/architecture/fixtures/stage4-event-consumer",
      tsconfig: "scripts/architecture/fixtures/stage4-event-consumer/tsconfig.json",
      ruleZones: PERMANENT_RULE_ZONES,
    } as const satisfies WorkspaceArchitecture;

    await expect(
      checkArchitecture(
        REPOSITORY_ROOT,
        { version: 1, workspaces: [apiWorkspace, consumerWorkspace] },
        () => {},
      ),
    ).rejects.toThrow(
      "Unregistered event delivery consumer in fixture-event-consumer: consumer.ts#unregisteredCrossWorkspaceConsumer calls fixture-event-api#subscribeTopic.",
    );
  });

  test("attributes declarations behind a linked workspace package to that workspace", async () => {
    const files = {
      "../packages/api/package.json": JSON.stringify({
        name: "@fixture/linked-api",
        types: "index.ts",
      }),
      "../packages/api/index.ts": "export declare function subscribeTopic(): void;",
      "consumer.ts": [
        'import { subscribeTopic } from "@fixture/linked-api";',
        "export function consume(): void {",
        "  subscribeTopic();",
        "}",
      ].join("\n"),
    };
    await withProgramFixture(files, async ({ repositoryRoot, workspaceRoot, workspace }) => {
      const scope = path.join(workspaceRoot, "node_modules/@fixture");
      mkdirSync(scope, { recursive: true });
      symlinkSync("../../../packages/api", path.join(scope, "linked-api"), "dir");
      // The compiler reports real paths, while package roots keep the spelling of the checkout.
      const checkout = path.join(repositoryRoot, "checkout");
      symlinkSync(repositoryRoot, checkout, "dir");
      const analyzeLinked = (apiRoot: string) =>
        analyze(workspace, {
          repositoryRoot: checkout,
          analysis: {
            packageRoots: [
              { packageName: "fixture-repository", root: checkout },
              { packageName: "@fixture/linked-api", root: path.join(checkout, apiRoot) },
            ],
            eventDeliveryApiPackages: ["@fixture/linked-api"],
          },
        });

      await expect(analyzeLinked("packages/api")).rejects.toThrow(
        "consumer.ts#consume calls @fixture/linked-api#subscribeTopic.",
      );
      expect(await analyzeLinked("packages/other")).toEqual([]);
    });
  });

  test("requires an exhaustive registered delivery policy", async () => {
    const [good, bad] = await Promise.all([
      findingsFor("architecture/event-delivery-policy-exhaustiveness", "stage4-events.ts", {
        eventDeliveryApis: [
          fixtureDeliveryApi("FixtureDeliveryApi.good", "exhaustiveDeliveryPolicy"),
        ],
      }),
      findingsFor("architecture/event-delivery-policy-exhaustiveness", "stage4-events.ts", {
        eventDeliveryApis: [
          fixtureDeliveryApi("FixtureDeliveryApi.good", "incompleteDeliveryPolicy"),
        ],
      }),
    ]);

    expect(good).toEqual([]);
    expectOnlyFinding(bad, "DeadLetterFailed");
    expect(bad[0]?.suggestion).toContain("retry");
  });

  test("fails closed when an enforced event registration drifts", async () => {
    await expect(rawBoundaryFindings("RawFixtureBus.missing")).rejects.toThrow(
      "must resolve to exactly one declaration; found 0",
    );
  });
});

describe.concurrent("Stage 5 presentation architecture rules", () => {
  test("requires an explicit exhaustive tool codec registry without spread, broad, missing, or extra keys", async () => {
    const [
      complete,
      validAlias,
      invalidAlias,
      incomplete,
      extra,
      broadTyped,
      duplicateCatalog,
      broadCatalog,
    ] = await Promise.all([
      toolRegistryFindings("completeToolCodecs"),
      toolRegistryFindings("completeToolCodecs", {
        aliases: [{ module: "stage5-tools.ts", exportName: "completeToolCodecsAlias" }],
      }),
      toolRegistryFindings("completeToolCodecs", {
        aliases: [{ module: "stage5-tools.ts", exportName: "invalidToolCodecsAlias" }],
      }),
      toolRegistryFindings("incompleteToolCodecs"),
      toolRegistryFindings("extraToolCodecs"),
      toolRegistryFindings("broadTypedToolCodecs"),
      toolRegistryFindings("completeToolCodecs", {
        canonicalTools: { module: "stage5-tools.ts", exportName: "duplicateCanonicalTuiToolNames" },
      }),
      toolRegistryFindings("completeToolCodecs", {
        canonicalTools: { module: "stage5-tools.ts", exportName: "broadCanonicalTuiToolNames" },
      }),
    ]);
    expect(complete).toEqual([]);
    expect(validAlias).toEqual([]);
    expectOnlyFinding(invalidAlias, "aliases do not reference");

    await Promise.all(
      [
        "spreadToolCodecs",
        "broadToolCodecs",
        "broadTypedToolCodecs",
        "incompleteToolCodecs",
        "extraToolCodecs",
      ].map(async (exportName) => {
        const findings = await toolRegistryFindings(exportName);
        expect(findings).toHaveLength(1);
      }),
    );
    expect(incomplete[0]?.message).toContain("codecs missing");
    expect(extra[0]?.message).toContain("future_tool");
    expect(broadTyped[0]?.message).toContain("broad index signature");
    expectOnlyFinding(duplicateCatalog, "catalog contains duplicates");
    expectOnlyFinding(broadCatalog, "not a literal tuple");
  });

  test("resolves a shared cross-workspace tool catalog and reports protocol drift", async () => {
    const registration = {
      ...fixtureToolCodecRegistry("completeToolCodecs"),
      canonicalTools: {
        package: "fixture-shared-protocol",
        module: "tool-catalog.ts",
        exportName: "SHARED_TOOL_NAMES",
      },
    } satisfies ToolCodecRegistryRegistration;
    const workspace = {
      ...BASE_WORKSPACE,
      ruleZones: {
        "architecture/complete-tool-codec-registry": [{ include: "stage5-tools.ts" }],
      },
      toolCodecRegistries: [registration],
    } satisfies WorkspaceArchitecture;
    const packageRoots = [
      { packageName: workspace.packageName, root: FIXTURE_ROOT },
      {
        packageName: "fixture-shared-protocol",
        root: path.join(FIXTURE_ROOT, "shared-protocol"),
      },
    ];

    expect(await analyze(workspace, { analysis: { packageRoots } })).toEqual([]);
    const drifted = {
      ...workspace,
      toolCodecRegistries: [
        {
          ...registration,
          canonicalTools: {
            ...registration.canonicalTools,
            exportName: "DRIFTED_SHARED_TOOL_NAMES",
          },
        },
      ],
    } satisfies WorkspaceArchitecture;
    const findings = await analyze(drifted, { analysis: { packageRoots } });
    expectOnlyFinding(findings, "future_tool");
  });

  test("rejects duplicate values, unresolved packages, and non-exact tool registry declarations in manifest integrity", () => {
    const registry = fixtureToolCodecRegistry("completeToolCodecs");
    const valid = {
      ...BASE_WORKSPACE,
      ruleZones: {
        ...PERMANENT_RULE_ZONES,
        "architecture/complete-tool-codec-registry": [{ include: "stage5-tools.ts" }],
      },
      toolCodecRegistries: [registry],
    } satisfies WorkspaceArchitecture;
    expectValidManifest(valid);
    expectManifestError("Duplicate tool codec registry registration", {
      ...valid,
      toolCodecRegistries: [registry, registry],
    });
    expectManifestError("Duplicate tool codec registry value registration", {
      ...valid,
      toolCodecRegistries: [{ ...registry, aliases: [registry.identity] }],
    });
    expectManifestError("is not an active workspace package", {
      ...valid,
      toolCodecRegistries: [
        {
          ...registry,
          canonicalTools: {
            package: "@fixture/missing-protocol",
            module: "tool-catalog.ts",
            exportName: "TOOL_NAMES",
          },
        },
      ],
    });
    expectManifestError("must name an exact symbol", {
      ...valid,
      ruleZones: {
        ...valid.ruleZones,
        "architecture/complete-tool-codec-registry": [{ include: "stage5-*.ts" }],
      },
      toolCodecRegistries: [
        { ...registry, identity: { module: "stage5-*.ts", exportName: "completeToolCodecs" } },
      ],
    });
  });

  test("requires exact non-generic Result decoders with unknown boundary input and decoded outputs", async () => {
    expect(
      await findingsFor("architecture/result-decoder-contract", "stage5-tools.ts", {
        resultDecoders: [fixtureResultDecoder("decodeKnownToolObservation")],
      }),
    ).toEqual([]);
    await Promise.all(
      [
        "genericToolDecoder",
        "nonResultToolDecoder",
        "unknownSuccessToolDecoder",
        "unknownErrorToolDecoder",
        "nestedUnknownErrorToolDecoder",
        "nestedAnyErrorToolDecoder",
        "nestedNeverErrorToolDecoder",
        "typedInputToolDecoder",
      ].map(async (exportName) => {
        const findings = await findingsFor(
          "architecture/result-decoder-contract",
          "stage5-tools.ts",
          {
            resultDecoders: [fixtureResultDecoder(exportName)],
          },
        );
        expectOnlyFinding(findings, "invalid");
      }),
    );
  });

  test("requires Result decoder registrations to be exact and unique", () => {
    const decoder = fixtureResultDecoder("decodeKnownToolObservation");
    const valid = {
      ...BASE_WORKSPACE,
      ruleZones: {
        ...PERMANENT_RULE_ZONES,
        "architecture/result-decoder-contract": [{ include: "stage5-tools.ts" }],
      },
      resultDecoders: [decoder],
      operationalResultApis: [decoder.identity],
    } satisfies WorkspaceArchitecture;
    expectValidManifest(valid);
    expectManifestError("Duplicate Result decoder registration", {
      ...valid,
      resultDecoders: [decoder, decoder],
    });
    expectManifestError("must name an exact symbol", {
      ...valid,
      resultDecoders: [
        { ...decoder, identity: { module: "stage5-tools.ts", exportName: "decode*" } },
      ],
      operationalResultApis: [{ module: "stage5-tools.ts", exportName: "decode*" }],
    });
  });

  test("every Result decoder registration owns its exact Zod parser calls", async () => {
    const decoder = {
      ...fixtureResultDecoder("registeredDecode"),
      identity: { module: "boundary.ts", exportName: "registeredDecode" },
    };
    const findings = await findingsFor("architecture/no-unregistered-decoder", "boundary.ts", {
      resultDecoders: [decoder],
    });
    expect(findings).toHaveLength(1);
  });

  test("recursively rejects unknown in parameters, returns, aliases, properties, generics, maps, unions, and locals", async () => {
    const findings = await findingsFor("architecture/unknown-free-module", "stage5-render-bad.ts", {
      unknownFreeModules: [{ module: "stage5-render-bad.ts" }],
    });
    expectMentions(findings, "message", {
      present: [
        "type alias DirectUnknownAlias",
        "type alias NestedUnknownAlias",
        "property payload",
        "parameter value",
        "return type",
        "local local",
        "parameter contract",
      ],
    });
    expectMentions(findings, "identity", {
      present: [
        "importedMethodOnly",
        "importedCallOnly",
        "importedNestedMethod",
        "importedOverBudget",
      ],
      absent: ["importedRecursive"],
    });

    expect(
      await findingsFor("architecture/unknown-free-module", "stage5-render-good.ts", {
        unknownFreeModules: [{ module: "stage5-render-good.ts" }],
      }),
    ).toEqual([]);
  });

  test("forbids every decoder registration inside an unknown-free render module", () => {
    const identity = { module: "stage5-render-good.ts", exportName: "renderToolProjection" };
    const workspace = {
      ...BASE_WORKSPACE,
      ruleZones: {
        ...PERMANENT_RULE_ZONES,
        "architecture/unknown-free-module": [{ include: "stage5-render-good.ts" }],
      },
      unknownFreeModules: [{ module: "stage5-render-good.ts" }],
    } satisfies WorkspaceArchitecture;
    expectManifestError("cannot own boundary decoder", {
      ...workspace,
      boundaryDecoders: [{ identity, category: "projection" }],
    });
    expectManifestError("cannot own Result decoder", {
      ...workspace,
      ruleZones: {
        ...workspace.ruleZones,
        "architecture/result-decoder-contract": [{ include: "stage5-render-good.ts" }],
      },
      resultDecoders: [{ ...fixtureResultDecoder("renderToolProjection"), identity }],
      operationalResultApis: [identity],
    });
    expectManifestError("cannot own tool codec registry", {
      ...workspace,
      ruleZones: {
        ...workspace.ruleZones,
        "architecture/complete-tool-codec-registry": [{ include: "stage5-render-good.ts" }],
      },
      toolCodecRegistries: [{ ...fixtureToolCodecRegistry("renderToolProjection"), identity }],
    });
  });

  test("keeps ToolProjection switches closed and exhaustive", async () => {
    expect(
      await findingsFor("architecture/closed-union-exhaustiveness", "stage5-render-good.ts"),
    ).toEqual([]);
    const findings = await findingsFor(
      "architecture/closed-union-exhaustiveness",
      "stage5-render-bad.ts",
    );
    expectOnlyFinding(findings, '"malformed-known-tool"');
  });
});

describe.concurrent("Stage 6 persistence and SQLite architecture", () => {
  const realRoot = path.join(import.meta.dir, "fixtures/real-libraries");
  const realWorkspaceBase = { ...REAL_LIBRARIES_WORKSPACE, name: "real-stage6" } as const;

  const persistedCodecZones = {
    "architecture/persisted-codec-contract": [{ include: "stage6-persistence.ts" }],
    "architecture/persisted-codec-fixture-catalog": [{ include: "stage6-persistence.ts" }],
  } as const;

  function persistedCodec(
    exportName: string,
    fixtureExportName: string,
    provenance: PersistedCodecRegistration["provenance"] = [
      "current",
      "migrated",
      "missing-defaulted",
    ],
  ): PersistedCodecRegistration {
    return {
      identity: { module: "stage6-persistence.ts", exportName },
      inputParameter: 0,
      fixtureCatalog: { module: "stage6-persistence.ts", exportName: fixtureExportName },
      provenance,
    };
  }

  const transactionAdapter: SqliteTransactionAdapterRegistration = {
    identity: { module: "stage6-transactions.ts", exportName: "runFixtureSqliteTransaction" },
    databaseParameter: 0,
    operationParameter: 1,
    rollbackSentinel: { module: "stage6-transactions.ts", exportName: "FixtureRollback" },
    panicClassifier: { package: "better-result", exportName: "Panic.is" },
    driverErrorClassifier: {
      module: "stage6-transactions.ts",
      exportName: "classifyFixtureSqliteDriverError",
    },
  };

  function transactionConsumer(exportName: string): SqliteTransactionConsumerRegistration {
    return {
      identity: { module: "stage6-transactions.ts", exportName },
      adapter: transactionAdapter.identity,
    };
  }

  test("validates real persisted codec contracts, provenance, fixtures, and consumer linkage", async () => {
    const codecs = [
      persistedCodec("decodeFixtureStringArray", "fixtureStringArrayCases"),
      persistedCodec("decodeFixtureImportance", "fixtureImportanceCases"),
      persistedCodec("decodeFixtureAboutness", "fixtureAboutnessCases"),
      persistedCodec("decodeFixtureBytes", "fixtureBytesCases"),
      persistedCodec("decodeRequiredFixture", "requiredFixtureCases", ["current", "migrated"]),
    ];
    const findings = await analyze({
      ...realWorkspaceBase,
      ruleZones: persistedCodecZones,
      persistedCodecs: codecs,
      persistedStoreConsumers: [
        {
          identity: {
            module: "stage6-persistence.ts",
            exportName: "consumeFixturePersistence",
          },
          codecs: [codecs[0]!.identity],
        },
      ],
      operationalResultApis: [
        ...codecs.map(({ identity }) => identity),
        { module: "stage6-persistence.ts", exportName: "consumeFixturePersistence" },
      ],
    });
    expect(findings).toEqual([]);
  });

  test("rejects drifted provenance and incomplete or mislabeled fixture catalogs", async () => {
    const findings = await analyze({
      ...realWorkspaceBase,
      ruleZones: persistedCodecZones,
      persistedCodecs: [
        persistedCodec("decodeFixtureWithWrongProvenance", "incompleteFixtureCases"),
      ],
      operationalResultApis: [
        { module: "stage6-persistence.ts", exportName: "decodeFixtureWithWrongProvenance" },
      ],
    });
    expect(findings.map(({ rule }) => rule).sort()).toEqual([
      "architecture/persisted-codec-contract",
      "architecture/persisted-codec-fixture-catalog",
    ]);
    expectMentions(findings, "message", {
      present: ["provenance must be exactly", "missing-defaulted"],
    });
  });

  test("allows clean-break persisted codecs to reject legacy values explicitly", () => {
    const cleanBreakCodec = {
      ...persistedCodec("decodeRequiredFixture", "requiredFixtureCases", ["current"]),
      legacyOutcome: "rejected" as const,
    };
    const workspace = {
      ...realWorkspaceBase,
      ruleZones: { ...PERMANENT_RULE_ZONES, ...persistedCodecZones },
      persistedCodecs: [cleanBreakCodec],
      operationalResultApis: [cleanBreakCodec.identity],
    } satisfies WorkspaceArchitecture;
    expectValidManifest(workspace);
    expectManifestError("cannot declare 'migrated' provenance", {
      ...workspace,
      persistedCodecs: [{ ...cleanBreakCodec, provenance: ["current", "migrated"] }],
    });
    expectManifestError("must declare 'migrated' provenance", {
      ...workspace,
      persistedCodecs: [{ ...cleanBreakCodec, legacyOutcome: undefined }],
    });
  });

  test("fails closed for aliased unregistered persisted consumers and fixture catalogs", async () => {
    const codec = persistedCodec("decodeFixtureStringArray", "fixtureStringArrayCases");
    const unregisteredConsumerWorkspace = {
      ...realWorkspaceBase,
      ruleZones: persistedCodecZones,
      persistedCodecs: [codec],
      operationalResultApis: [codec.identity],
    } satisfies WorkspaceArchitecture;
    await expect(analyze(unregisteredConsumerWorkspace)).rejects.toThrow(
      "Unregistered persisted store consumer",
    );

    const unregisteredCatalogWorkspace = {
      ...realWorkspaceBase,
      ruleZones: {
        "architecture/persisted-codec-fixture-catalog": [
          { include: "stage6-unregistered-catalog.ts" },
        ],
      },
    } satisfies WorkspaceArchitecture;
    await expect(analyze(unregisteredCatalogWorkspace)).rejects.toThrow(
      "Unregistered persisted codec fixture catalog",
    );
  });

  test("validates the real bun:sqlite adapter and detects Err returned by a raw callback", async () => {
    const findings = await analyze({
      ...realWorkspaceBase,
      ruleZones: {
        "architecture/sqlite-transaction-adapter-contract": [{ include: "stage6-transactions.ts" }],
        "architecture/no-result-err-in-sqlite-callback": [{ include: "stage6-transactions.ts" }],
        "architecture/no-manual-result-branching": [{ include: "stage6-transactions.ts" }],
      },
      sqliteTransactionAdapters: [transactionAdapter],
      operationalResultApis: [transactionAdapter.identity],
    });
    expect(
      findings.filter(
        ({ rule, identity }) =>
          rule === "architecture/no-result-err-in-sqlite-callback" &&
          identity.includes("rawDriverCallbackReturningErr"),
      ),
    ).toHaveLength(1);
    expect(findingsOf(findings, "architecture/sqlite-transaction-adapter-contract")).toEqual([]);
    expect(findingsOf(findings, "architecture/no-manual-result-branching")).toHaveLength(1);
    expect(
      findings.find(({ rule }) => rule === "architecture/no-manual-result-branching")?.identity,
    ).toContain("inspectAdapterOwnedStatus");
  });

  test("rejects non-private sentinels and inexact Panic or driver classifiers", async () => {
    const inexactAdapter = {
      ...transactionAdapter,
      rollbackSentinel: {
        module: "stage6-transactions.ts",
        exportName: "ExportedFixtureRollback",
      },
      panicClassifier: { package: "better-result", exportName: "Panic" },
      driverErrorClassifier: {
        module: "stage6-transactions.ts",
        exportName: "fixtureRowCount",
      },
    } satisfies SqliteTransactionAdapterRegistration;
    const findings = await analyze({
      ...realWorkspaceBase,
      ruleZones: {
        "architecture/sqlite-transaction-adapter-contract": [{ include: "stage6-transactions.ts" }],
      },
      sqliteTransactionAdapters: [inexactAdapter],
      operationalResultApis: [inexactAdapter.identity],
    });
    expectOnlyFinding(
      findings,
      "rollback sentinel is exported instead of private",
      "exact Panic classifier",
      "exact SQLite driver classifier",
    );
  });

  test("requires exact captured-cause, thrown Panic, and callback-state SQLite proofs", async () => {
    const source = readFileSync(path.join(realRoot, "stage6-transactions.ts"), "utf8");
    const mutations = [
      [
        "const driverFailure = classifyFixtureSqliteDriverError(cause);",
        'const driverFailure = classifyFixtureSqliteDriverError(new Error("unrelated"));',
        "exact SQLite driver classifier",
      ],
      [
        "if (Panic.is(cause)) throw cause;",
        "void Panic.is(cause);\n  if (cause instanceof Panic) throw cause;",
        "exact Panic classifier result",
      ],
      [
        "if (Panic.is(cause)) throw cause;",
        "if (!Panic.is(cause)) throw cause;",
        "exact Panic classifier result",
      ],
      [
        "if (Panic.is(cause)) throw cause;",
        "if (Panic.is(cause) && cause instanceof Error) throw cause;",
        "exact Panic classifier result",
      ],
      [
        "if (Panic.is(cause)) throw cause;",
        "if (Panic.is(cause)) {\n    if (cause instanceof Error) throw cause;\n  }",
        "exact Panic classifier result",
      ],
      [
        "const driverFailure = classifyFixtureSqliteDriverError(cause);",
        "const driverFailure = classifyFixtureSqliteDriverError(Object.assign(cause, { mixed: true }));",
        "exact SQLite driver classifier",
      ],
      [
        "const driverFailure = classifyFixtureSqliteDriverError(cause);\n    if (driverFailure) return Result.err(driverFailure);",
        'void classifyFixtureSqliteDriverError(cause);\n    const driverFailure = new FixtureDriverFailed({ message: "fabricated" });\n    return Result.err(driverFailure);',
        "returned driver Err",
      ],
      [
        "const driverFailure = classifyFixtureSqliteDriverError(cause);\n    if (driverFailure) return Result.err(driverFailure);",
        "const driverFailure = classifyFixtureSqliteDriverError(cause);\n    const copiedDriverFailure = driverFailure;\n    if (driverFailure) return Result.err(copiedDriverFailure);",
        "returned driver Err",
      ],
      [
        "const driverFailure = classifyFixtureSqliteDriverError(cause);\n    if (driverFailure) return Result.err(driverFailure);",
        'let driverFailure = classifyFixtureSqliteDriverError(cause);\n    driverFailure = new FixtureDriverFailed({ message: "overwritten" });\n    if (driverFailure) return Result.err(driverFailure);',
        "returned driver Err",
      ],
      [
        "throw rollbackSentinel;",
        "throw new FixtureRollback(result);",
        "raw driver callback does not throw the rollback sentinel",
      ],
      [
        'throw new Panic({ message: "fixture transaction atomicity is unknown", cause });',
        'void new Panic({ message: "fixture transaction atomicity is unknown", cause });',
        "escalate unknown transaction atomicity",
      ],
      [
        "if (rollbackSentinel !== undefined || callbackCompleted) {",
        "if (cause instanceof Error) {",
        "escalate unknown transaction atomicity",
      ],
    ] as const;

    const verify = async ([before, after, expected]: (typeof mutations)[number]) => {
      // Outside the repository: `bun run check` runs fmt and lint over this tree in parallel.
      const fixtureRoot = mkdtempSync(path.join(tmpdir(), "lilac-sqlite-contract-mutation-"));
      const relativeRoot = path.relative(REPOSITORY_ROOT, fixtureRoot);
      try {
        writeFileSync(
          path.join(fixtureRoot, "tsconfig.json"),
          JSON.stringify({
            extends: path.join(realRoot, "tsconfig.json"),
            compilerOptions: { typeRoots: [path.join(REPOSITORY_ROOT, "node_modules/@types")] },
            include: ["stage6-transactions.ts"],
          }),
        );
        writeFileSync(
          path.join(fixtureRoot, "stage6-transactions.ts"),
          source.replace(before, after),
        );
        const workspace = {
          ...realWorkspaceBase,
          root: relativeRoot,
          tsconfig: `${relativeRoot}/tsconfig.json`,
          ruleZones: {
            "architecture/sqlite-transaction-adapter-contract": [
              { include: "stage6-transactions.ts" },
            ],
          },
          sqliteTransactionAdapters: [transactionAdapter],
          operationalResultApis: [transactionAdapter.identity],
        } satisfies WorkspaceArchitecture;
        const findings = await analyze(workspace);
        expectOnlyFinding(findings, expected);
      } finally {
        rmSync(fixtureRoot, { recursive: true, force: true });
      }
    };
    await Promise.all(mutations.map(verify));
  }, 30_000);

  test("manifest integrity requires exact Panic identity and operational linkage", () => {
    const base = {
      ...realWorkspaceBase,
      ruleZones: {
        ...PERMANENT_RULE_ZONES,
        "architecture/sqlite-transaction-adapter-contract": [{ include: "stage6-transactions.ts" }],
        "architecture/sqlite-transaction-consumer": [{ include: "stage6-transactions.ts" }],
        "architecture/no-result-err-in-sqlite-callback": [{ include: "stage6-transactions.ts" }],
      },
      sqliteTransactionAdapters: [transactionAdapter],
      sqliteTransactionConsumers: [transactionConsumer("goodFixtureTransactionConsumer")],
      operationalResultApis: [
        transactionAdapter.identity,
        { module: "stage6-transactions.ts", exportName: "goodFixtureTransactionConsumer" },
      ],
    } satisfies WorkspaceArchitecture;
    expectValidManifest(base);
    expectManifestError("exact better-result#Panic.is", {
      ...base,
      sqliteTransactionAdapters: [
        {
          ...transactionAdapter,
          panicClassifier: { package: "better-result", exportName: "Panic" },
        },
      ],
    });
    expectManifestError("must also be listed in operationalResultApis", {
      ...base,
      operationalResultApis: [transactionAdapter.identity],
    });
  });

  test("requires transaction consumers to call the exact registered adapter", async () => {
    const findings = await analyze({
      ...realWorkspaceBase,
      ruleZones: {
        "architecture/sqlite-transaction-consumer": [{ include: "stage6-transactions.ts" }],
      },
      sqliteTransactionAdapters: [transactionAdapter],
      sqliteTransactionConsumers: [
        transactionConsumer("goodFixtureTransactionConsumer"),
        transactionConsumer("badFixtureTransactionConsumer"),
      ],
      operationalResultApis: [
        transactionAdapter.identity,
        { module: "stage6-transactions.ts", exportName: "goodFixtureTransactionConsumer" },
        { module: "stage6-transactions.ts", exportName: "badFixtureTransactionConsumer" },
      ],
    });
    expect(findings).toHaveLength(1);
    expect(findings[0]?.rule).toBe("architecture/sqlite-transaction-consumer");
    expect(findings[0]?.identity).toContain("badFixtureTransactionConsumer");
  });

  test("fails closed for an unregistered SQLite transaction consumer", async () => {
    const workspace = {
      ...realWorkspaceBase,
      ruleZones: {
        "architecture/sqlite-transaction-consumer": [{ include: "stage6-transactions.ts" }],
      },
      sqliteTransactionAdapters: [transactionAdapter],
      sqliteTransactionConsumers: [transactionConsumer("badFixtureTransactionConsumer")],
      operationalResultApis: [
        transactionAdapter.identity,
        { module: "stage6-transactions.ts", exportName: "badFixtureTransactionConsumer" },
      ],
    } satisfies WorkspaceArchitecture;
    await expect(analyze(workspace)).rejects.toThrow("Unregistered SQLite transaction consumer");
  });

  test("ignores calls that only share a name with a persistence target", async () => {
    const findings = await analyze(BASE_WORKSPACE, {
      analysis: {
        persistence: {
          persistedCodecs: [
            {
              packageName: BASE_WORKSPACE.packageName,
              identity: { module: "missing-codec.ts", exportName: "safeParse" },
            },
          ],
          sqliteTransactionAdapters: [
            {
              packageName: BASE_WORKSPACE.packageName,
              identity: { module: "missing-transaction.ts", exportName: "transaction" },
            },
          ],
          scanAllProductionModules: true,
        },
      },
    });
    expect(findings).toEqual([]);
  });

  test("executes real better-result codecs and bun:sqlite commit, rollback, driver, and Panic fixtures", async () => {
    const process = Bun.spawn(
      ["bun", "scripts/architecture/fixtures/real-libraries/stage6-runtime.ts"],
      { cwd: REPOSITORY_ROOT, stdout: "pipe", stderr: "pipe" },
    );
    const [exitCode, stderr] = await Promise.all([
      process.exited,
      new Response(process.stderr).text(),
    ]);
    expect(stderr).toBe("");
    expect(exitCode).toBe(0);
  });
});

describe.concurrent("permanent architecture governance", () => {
  test("keeps active workspaces covered by permanent and exact registration rules", () => {
    expect(architectureManifest.workspaces.map(({ root }) => root).sort()).toEqual(
      ACTIVE_WORKSPACES.map(([root]) => root).sort(),
    );
    for (const workspace of architectureManifest.workspaces) {
      for (const rule of FINAL_PACKAGE_WIDE_ARCHITECTURE_RULES) {
        expect(workspace.ruleZones[rule]).toEqual([{ include: "**" }]);
      }
      expect(workspace.structuredLoggers.length).toBeGreaterThan(0);
      for (const rule of EXACT_REGISTRATION_ARCHITECTURE_RULES) {
        expect(
          workspace.ruleZones[rule]?.every(({ include }) => !include.includes("*")),
        ).toBeTrue();
      }
    }
    expect(() => assertArchitectureManifestIntegrity(architectureManifest)).not.toThrow();
  });

  test("retains the canonical event catalog and representative delivery consumers", () => {
    const eventBus = architectureManifest.workspaces.find(
      ({ name }) => name === "packages/event-bus",
    );
    if (!eventBus) throw new Error("Event architecture workspace missing");

    expect(eventBus.eventCodecRegistries).toContainEqual({
      identity: { module: "lilac-codecs.ts", exportName: "lilacEventCodecRegistry" },
      catalog: { module: "lilac-spec.ts", exportName: "LILAC_EVENTS" },
      catalogHelper: { module: "define-lilac-events.ts", exportName: "defineLilacEvents" },
      registryHelper: {
        module: "define-lilac-events.ts",
        exportName: "createLilacEventCodecRegistry",
      },
    });

    const consumers = new Set(
      architectureManifest.workspaces.flatMap((workspace) =>
        workspace.eventDeliveryConsumers.map(
          ({ identity, operations }) =>
            `${workspace.root}/${identity.module}#${identity.exportName}:${[...operations].sort().join(",")}`,
        ),
      ),
    );
    for (const required of [
      "apps/core/src/surface/bridge/bus-agent-runner.ts#startBusAgentRunner:subscribeTopic",
      "packages/workflow/src/workflow-engine.ts#WorkflowEngine.waitForAgentRequest:fetchTopic,subscribeTopic",
      "packages/workflow/src/workflow-progress-projector.ts#WorkflowProgressProjector.startWorkflowProgressSubscriptionResult:subscribeTopic",
    ]) {
      expect(consumers).toContain(required);
    }
  });

  test("retains representative persisted codec fixture registrations", () => {
    const registrations = new Set(
      architectureManifest.workspaces.flatMap((workspace) =>
        workspace.persistedCodecs.map(
          ({ identity, fixtureCatalog }) =>
            `${workspace.root}/${identity.module}#${identity.exportName}->${workspace.root}/${fixtureCatalog.module}#${fixtureCatalog.exportName}`,
        ),
      ),
    );

    for (const required of [
      "packages/workflow/src/workflow-persistence-codec.ts#decodeWorkflowPersistenceRow->packages/workflow/src/workflow-persistence-codec.ts#workflowPersistenceRowCodecCases",
      "packages/utils/codex-oauth.ts#decodeCodexTokens->packages/utils/codex-oauth.ts#codexTokensCodecCases",
    ]) {
      expect(registrations).toContain(required);
    }
  });

  test("retains representative boundary decoders", () => {
    const decoders = new Set(
      architectureManifest.workspaces.flatMap((workspace) =>
        workspace.boundaryDecoders.map(
          ({ identity, category }) =>
            `${workspace.root}/${identity.module}#${identity.exportName}:${category}`,
        ),
      ),
    );
    for (const required of [
      "apps/tui/src/session.ts#decodeTuiBootstrap:wire",
      "apps/tui/src/auth.ts#decodeOperatorSession:wire",
      "apps/core/src/tool-server/create-tool-server.ts#normalizeSuccessfulToolValue:plugin",
      "apps/core/src/surface/bridge/bus-agent-runner/raw.ts#parseRequestControlFromRaw:projection",
      "packages/workflow/src/workflow-action-resolver.ts#decodeWorkflowActionOutboxEvent:persistence",
      "apps/tool-bridge/client.ts#projectBridgeFailure:wire",
      "packages/plugin-runtime/server-tool-result.ts#decodeServerToolResult:plugin",
      "packages/plugin-runtime/server-tool-result.ts#transform.<callback@1>@2:plugin",
      "packages/utils/custom-commands.ts#decodeCustomCommandResult:plugin",
    ]) {
      expect(decoders).toContain(required);
    }
  });

  test("retains critical exact exception registrations and approvals", () => {
    const registrations = new Set(
      architectureManifest.workspaces.flatMap((workspace) =>
        workspace.exceptionAdapters.map(
          ({ identity, category, externalApi, direction }) =>
            `${workspace.root}/${identity.module}#${identity.exportName}:${category}:${externalApi.package}#${externalApi.exportName}:${direction}`,
        ),
      ),
    );
    const approvals = new Set(
      architectureManifest.approvedExceptionAdapters.map(
        ({ workspace, callable, category, externalApi, mode }) =>
          `${workspace}/${callable.module}#${callable.exportName}:${category}:${externalApi.package}#${externalApi.exportName}:${mode}`,
      ),
    );
    const required = [
      "packages/surface-contracts/src/produced-ref-guard.ts#signalSurfaceAdapterContractViolation:defect-supervisor:better-result#Panic:signal-host",
    ];

    for (const identity of required) {
      expect(registrations).toContain(identity);
      expect(approvals).toContain(identity);
    }

    for (const stale of [
      "apps/core/src/tool-server/tools/mcp.ts#resultToMcpToolValue.err.<callback>",
      "apps/core/src/tool-server/tools/attachment.ts#adaptAttachmentResultToToolHost.err.<callback>",
      "apps/core/src/tool-server/tools/programmatic-workflow.ts#adaptWorkflowToolResultToHost.err.<callback>",
      "apps/core/src/tool-server/create-tool-server.ts#isToolInputValidationCause",
      "packages/plugin-runtime/define-server-tool.ts#adaptServerToolDispatchResultToHost",
    ]) {
      expect([...registrations].some((registration) => registration.startsWith(stale))).toBeFalse();
      expect([...approvals].some((approval) => approval.startsWith(stale))).toBeFalse();
    }
  });

  test("retains Level-2 operational Result boundaries", () => {
    const registrations = new Set(
      architectureManifest.workspaces.flatMap((workspace) =>
        workspace.operationalResultApis.map(
          ({ module, exportName }) => `${workspace.root}/${module}#${exportName}`,
        ),
      ),
    );

    for (const required of [
      "packages/plugin-runtime/types.ts#ServerTool.call",
      "apps/core/src/tool-server/create-tool-server.ts#normalizeSuccessfulToolValue",
      "packages/plugin-runtime/server-tool-result.ts#decodeServerToolResult",
      "packages/plugin-runtime/define-server-tool.ts#createCallable.<callback>.invoke",
      "packages/plugin-runtime/define-server-tool.ts#lookupServerToolCallable",
      "packages/plugin-runtime/define-server-tool.ts#defineServerTool.call",
      "packages/plugin-runtime/hooks.ts#invokeLevel2Call",
      "packages/surface-contracts/src/server-tool.ts#DefinedServerTool.call",
      "packages/web-tools/src/web.ts#Web.call",
    ]) {
      expect(registrations).toContain(required);
    }

    const outputs = architectureManifest.workspaces.flatMap(
      ({ compatibilityOutputs }) => compatibilityOutputs,
    );
    expect(outputs).toContainEqual({
      sink: {
        kind: "local",
        module: "src/tool-server/create-tool-server.ts",
        exportName: "createToolServer.post.<callback@2>@2",
      },
      category: "http",
      reason: "Projects Level-2 Results to the established strict Core tool-server wire envelope.",
    });
  });

  test("rejects missing and broad exact-registration zones", () => {
    const decoder = fixtureResultDecoder("decodeKnownToolObservation");
    const workspace = {
      ...BASE_WORKSPACE,
      ruleZones: PERMANENT_RULE_ZONES,
      resultDecoders: [decoder],
      operationalResultApis: [decoder.identity],
    } satisfies WorkspaceArchitecture;
    expectManifestError(
      "exact architecture/result-decoder-contract zones must equal registered modules",
      workspace,
    );

    expectManifestError("Remove broad or stale zones", {
      ...workspace,
      ruleZones: {
        ...workspace.ruleZones,
        "architecture/result-decoder-contract": [{ include: "**" }],
      },
    });

    expectValidManifest({
      ...workspace,
      ruleZones: {
        ...workspace.ruleZones,
        "architecture/result-decoder-contract": [{ include: decoder.identity.module }],
      },
    });
  });

  test("requires registered Result boundaries in the operational catalog", () => {
    const decoder = fixtureResultDecoder("decodeKnownToolObservation");
    const workspace = {
      ...BASE_WORKSPACE,
      ruleZones: {
        ...PERMANENT_RULE_ZONES,
        "architecture/result-decoder-contract": [{ include: decoder.identity.module }],
      },
      resultDecoders: [decoder],
    } satisfies WorkspaceArchitecture;
    expectManifestError("must also be listed in operationalResultApis", workspace);
  });

  test("rejects stale operational Result identities", async () => {
    const workspace = {
      ...BASE_WORKSPACE,
      operationalResultApis: [{ module: "result.ts", exportName: "missingResultApi" }],
    } satisfies WorkspaceArchitecture;
    await expect(analyze(workspace)).rejects.toThrow(
      "must resolve to exactly one callable implementation; found 0",
    );
  });
});

describe.concurrent("real declaration integration", () => {
  const manualBranchingFindings = (name: string, include: string) =>
    analyze({
      ...REAL_LIBRARIES_WORKSPACE,
      name,
      ruleZones: { "architecture/no-manual-result-branching": [{ include }] },
    });

  test("rejects manual Result branch discrimination through real better-result declarations and aliases", async () => {
    const findings = await manualBranchingFindings(
      "real-libraries-manual-result-branching",
      "manual-result-branching-invalid.ts",
    );

    expect(findings).toHaveLength(22);
    expect(findings.map((finding) => finding.location?.line)).toEqual([
      14, 18, 22, 26, 32, 37, 38, 42, 43, 47, 48, 52, 52, 58, 58, 58, 66, 70, 74, 81, 98, 102,
    ]);
  });

  test("permits structural domain statuses, serialized envelopes, and Result composition", async () => {
    const findings = await manualBranchingFindings(
      "real-libraries-valid-result-composition",
      "manual-result-branching-valid.ts",
    );
    expect(findings).toEqual([]);
  });

  test("permits positive isErr guards on immutable locals and unchanged parameters", async () => {
    const findings = await manualBranchingFindings(
      "real-libraries-result-capture-settlement",
      "manual-result-capture-settlement-valid.ts",
    );
    expect(findings).toEqual([]);
  });

  test("rejects other guards, nested guards, and reassigned receivers", async () => {
    const findings = await manualBranchingFindings(
      "real-libraries-invalid-result-capture-settlement",
      "manual-result-capture-settlement-invalid.ts",
    );

    expect(findings).toHaveLength(10);
    expect(findings.every(({ rule }) => rule === "architecture/no-manual-result-branching")).toBe(
      true,
    );
  });

  test("rejects repeated Result matches and continuations nested in match continuations", async () => {
    const findings = await analyze({
      ...REAL_LIBRARIES_WORKSPACE,
      name: "real-libraries-result-continuation",
      ruleZones: {
        "architecture/no-repeated-result-match": [{ include: "result-continuation.ts" }],
        "architecture/no-nested-result-continuation": [{ include: "result-continuation.ts" }],
      },
    });

    expect(
      findings
        .map(({ rule, location }) => [rule, location?.line ?? 0] as const)
        .toSorted(([, left], [, right]) => left - right),
    ).toEqual([
      ["architecture/no-repeated-result-match", 11],
      ["architecture/no-repeated-result-match", 16],
      ["architecture/no-nested-result-continuation", 23],
      ["architecture/no-repeated-result-match", 49],
      ["architecture/no-nested-result-continuation", 63],
      ["architecture/no-nested-result-continuation", 74],
    ]);
  });

  test("recognizes real installed zod and better-result 3.0 declarations", async () => {
    const findings = await analyze({
      ...REAL_LIBRARIES_WORKSPACE,
      name: "real-libraries",
      ruleZones: Object.fromEntries(
        [
          "architecture/no-unregistered-decoder",
          "architecture/no-production-unwrap",
          "architecture/no-unmapped-result-capture",
        ].map((rule) => [rule, [{ include: "fixture.ts" }]]),
      ),
    });
    expect(findingsOf(findings, "architecture/no-unregistered-decoder")).toHaveLength(1);
    expect(findingsOf(findings, "architecture/no-production-unwrap")).toHaveLength(3);
    expect(findingsOf(findings, "architecture/no-unmapped-result-capture")).toHaveLength(1);
  });

  test("recursively rejects unknown error payloads through real better-result declarations", async () => {
    const resultDecoder = (exportName: string): ResultDecoderRegistration => ({
      identity: { module: "fixture.ts", exportName },
      category: "projection",
      inputParameter: 0,
    });
    const findings = await analyze({
      ...REAL_LIBRARIES_WORKSPACE,
      name: "real-libraries-result-decoder",
      ruleZones: {
        "architecture/result-decoder-contract": [{ include: "fixture.ts" }],
      },
      resultDecoders: [
        resultDecoder("decodeRealResult"),
        resultDecoder("decodeRealResultWithUnknownCause"),
      ],
    });

    expect(findings).toHaveLength(1);
    expect(findings[0]?.identity).toContain("decodeRealResultWithUnknownCause");
    expect(findings[0]?.message).toContain("Result error type is not specific");
  });

  test("enforces Stage 1 contracts and TaggedError redaction against real better-result declarations", async () => {
    const workspace = {
      ...REAL_LIBRARIES_WORKSPACE,
      name: "real-libraries-stage1",
      ruleZones: Object.fromEntries(
        [
          "architecture/no-unhandled-exception-contract",
          "architecture/no-unredacted-tagged-error-log",
          "architecture/fallible-api-result",
          "architecture/no-result-wire-leak",
        ].map((rule) => [rule, [{ include: "stage1.ts" }]]),
      ),
      structuredLoggers: [
        {
          sink: { kind: "local", module: "stage1.ts", exportName: "structuredLog" },
          reason: "Fixture logger accepts arbitrary structured fields.",
        },
        {
          sink: {
            kind: "external",
            package: "@stanley2058/simple-module-logger",
            exportName: "error",
          },
          reason: "Real logger accepts arbitrary structured fields.",
        },
      ],
      taggedErrorFormatters: [
        {
          kind: "external",
          package: "@stanley2058/lilac-utils",
          exportName: "formatTaggedErrorForLog",
        },
      ],
      operationalResultApis: [
        { module: "stage1.ts", exportName: "rejectingFallibleApi" },
        { module: "stage1.ts", exportName: "resultFallibleApi" },
        { module: "stage1.ts", exportName: "directResultFallibleApi" },
        { module: "stage1.ts", exportName: "resultFallibleStream" },
        { module: "stage1.ts", exportName: "inferredResultFallibleStream" },
        { module: "stage1.ts", exportName: "wrongResultFallibleStream" },
      ],
    } satisfies WorkspaceArchitecture;
    const findings = await analyze(workspace, {
      analysis: {
        packageRoots: [
          { packageName: workspace.packageName, root: path.join(REPOSITORY_ROOT, workspace.root) },
          {
            packageName: "@stanley2058/lilac-utils",
            root: path.join(REPOSITORY_ROOT, "packages/utils"),
          },
        ],
      },
    });

    const unhandled = findingsOf(findings, "architecture/no-unhandled-exception-contract");
    expect(unhandled).toHaveLength(9);
    expect(new Set(unhandled.map(({ identity }) => identity)).size).toBe(9);
    expectMentions(unhandled, "message", {
      present: [
        "Panic or unknown",
        "UnhandledService.load",
        "UnhandledCallableService.<call>",
        "UnhandledHandler.<call>",
        "laterExportedContract",
      ],
    });
    const redactionFindings = findingsOf(findings, "architecture/no-unredacted-tagged-error-log");
    const { structuredLoggers } = workspace;
    const unchecked = await analyze({
      ...workspace,
      structuredLoggers: structuredLoggers.map((logger) => ({
        ...logger,
        uncheckedModules: ["stage1.ts"],
      })),
    });
    const toLogger = ({ message }: ArchitectureDiagnostic) => message.includes("structured logger");
    expect(redactionFindings.some(toLogger)).toBeTrue();
    expect(unchecked.some(toLogger)).toBeFalse();
    expect(redactionFindings).toHaveLength(13);
    expect(
      redactionFindings.filter((finding) =>
        finding.identity.includes("destructureTaggedErrorMessage"),
      ),
    ).toHaveLength(2);
    expect(
      redactionFindings.filter((finding) => finding.identity.includes("assignTaggedErrorMessage")),
    ).toHaveLength(2);
    expectMentions(redactionFindings, "message", {
      present: ["JSON.stringify", "toJSON", "structured logger"],
    });
    expect(
      redactionFindings.every((finding) => finding.suggestion.includes("redacting")),
    ).toBeTrue();
    const fallibleFindings = findingsOf(findings, "architecture/fallible-api-result");
    expect(fallibleFindings).toHaveLength(2);
    expect(fallibleFindings[0]?.message).toContain("rejectingFallibleApi");
    expect(
      fallibleFindings.some((finding) => finding.message.includes("wrongResultFallibleStream")),
    ).toBeTrue();
    expect(
      fallibleFindings.every((finding) => finding.suggestion.includes("Promise<Result<T, E>>")),
    ).toBeTrue();
    const resultLeaks = findingsOf(findings, "architecture/no-result-wire-leak");
    expect(resultLeaks).toHaveLength(2);
    expect(resultLeaks.every((finding) => finding.message.includes("JSON.stringify"))).toBeTrue();
  });

  test("fails closed when a production module cannot be resolved", async () => {
    const workspace = {
      ...BASE_WORKSPACE,
      name: "diagnostics",
      packageName: "architecture-diagnostics",
      root: "scripts/architecture/fixtures/diagnostics",
      tsconfig: "scripts/architecture/fixtures/diagnostics/tsconfig.json",
      compatibilityOutputs: [
        {
          sink: {
            kind: "external",
            package: "architecture-fixture-missing-module",
            exportName: "missing",
          },
          category: "worker",
          reason: "Exercises targeted resolution validation for a registered sink.",
        },
      ],
    } satisfies WorkspaceArchitecture;
    await expect(analyze(workspace)).rejects.toThrow(
      "TypeScript cannot safely analyze diagnostics",
    );
  });

  test("does not request unrelated semantic diagnostics", async () => {
    const workspace = {
      ...BASE_WORKSPACE,
      name: "semantic-diagnostics",
      packageName: "architecture-semantic-diagnostics",
      root: "scripts/architecture/fixtures/diagnostics",
      tsconfig: "scripts/architecture/fixtures/diagnostics/semantic-tsconfig.json",
    } satisfies WorkspaceArchitecture;
    await expect(analyze(workspace)).resolves.toBeDefined();
  });
});

describe.concurrent("architecture Program construction", () => {
  test("checks production fixture modules while excluding test-owned fixture modules", async () => {
    const findings = await programFindings("architecture/no-unknown-assertion", {
      "src/fixtures/runtime.ts":
        "export function project(value: unknown) { return value as { id: string }; }\n",
      "tests/fixtures/support.ts":
        "export function project(value: unknown) { return value as { id: string }; }\n",
    });
    expect(findings.map(({ rule, location }) => ({ rule, file: location?.file }))).toEqual([
      { rule: "architecture/no-unknown-assertion", file: "src/fixtures/runtime.ts" },
    ]);
  });

  test("filters non-production roots, retains declarations, and resolves imported dependencies", async () => {
    await withProgramFixture(
      {
        "src/index.ts": [
          'import { decodeFixture } from "../tests/support.ts";',
          "export const imported = decodeFixture(1) as { id: string };",
          "export const declared = fixtureContract as { id: string };",
          "export const unloaded = rootOnly as { id: string };",
        ].join("\n"),
        "tests/support.ts": "export function decodeFixture(value: unknown) { return value; }\n",
        "tests/root-only.ts": "declare const rootOnly: unknown;\n",
        "tests/contracts.d.ts": "declare const fixtureContract: unknown;\n",
        "dist/generated.ts": "export const generated = true;\n",
      },
      async ({ repositoryRoot, workspaceRoot, workspace }) => {
        const findings = await analyze(
          {
            ...workspace,
            ruleZones: { "architecture/no-unknown-assertion": [{ include: "**" }] },
          },
          { repositoryRoot },
        );
        expect(findings.map(({ location }) => location?.line)).toEqual([2, 3]);

        const nonProductionRegistration = {
          ...workspace,
          ruleZones: {
            "architecture/persisted-codec-contract": [{ include: "tests/support.ts" }],
          },
          persistedCodecs: [
            {
              identity: { module: "tests/support.ts", exportName: "decodeFixture" },
              inputParameter: 0,
              fixtureCatalog: { module: "tests/support.ts", exportName: "fixtureCodecCases" },
              provenance: ["current", "migrated", "missing-defaulted"],
            },
          ],
        } satisfies WorkspaceArchitecture;
        await expect(analyze(nonProductionRegistration, { repositoryRoot })).rejects.toThrow(
          "must resolve to exactly one declaration; found 0",
        );

        const nonProductionOpenProtocol = {
          ...workspace,
          openProtocolAdapters: [
            openProtocolAdapter("decodeFixture", {
              identity: { module: "tests/support.ts", exportName: "decodeFixture" },
            }),
          ],
        } satisfies WorkspaceArchitecture;
        await expect(analyze(nonProductionOpenProtocol, { repositoryRoot })).rejects.toThrow(
          "must resolve to exactly one callable implementation; found 0",
        );

        const nonProductionOperationalApi = {
          ...workspace,
          operationalResultApis: [{ module: "tests/support.ts", exportName: "decodeFixture" }],
        } satisfies WorkspaceArchitecture;
        await expect(analyze(nonProductionOperationalApi, { repositoryRoot })).rejects.toThrow(
          "must resolve to exactly one callable implementation; found 0",
        );

        const nonProductionUnknownFreeModule = {
          ...workspace,
          ruleZones: {
            "architecture/unknown-free-module": [{ include: "tests/support.ts" }],
          },
          unknownFreeModules: [{ module: "tests/support.ts" }],
        } satisfies WorkspaceArchitecture;
        await expect(analyze(nonProductionUnknownFreeModule, { repositoryRoot })).rejects.toThrow(
          "must resolve to exactly one source module; found 0",
        );
      },
    );
  });

  test("requests blocking syntactic diagnostics only for production sources", async () => {
    const judge = (files: Readonly<Record<string, string>>) =>
      withProgramFixture(files, ({ repositoryRoot, workspace }) =>
        analyze(workspace, { repositoryRoot }),
      );
    await expect(
      judge({
        "src/index.ts": 'import "../tests/broken.ts";\nexport const valid = true;\n',
        "tests/broken.ts": "export const broken = ;\n",
      }),
    ).resolves.toBeDefined();
    await expect(judge({ "src/broken.ts": "export const broken = ;\n" })).rejects.toThrow(
      "TypeScript cannot safely analyze program-fixture",
    );
    await expect(
      judge({
        "src/first.ts": "export const first = 1;\n",
        "src/second.ts": "export const broken = ;\n",
        "src/third.ts": "export const third = 3;\n",
      }),
    ).rejects.toThrow("second.ts");
    await expect(
      judge({ "src/contracts.d.ts": "export declare const broken: ;\n" }),
    ).rejects.toThrow("TypeScript cannot safely analyze program-fixture");
  });
});

describe.concurrent("gate infrastructure", () => {
  test("links the compiler version that the repository typechecks with", () => {
    const { devDependencies } = JSON.parse(
      readFileSync(path.join(REPOSITORY_ROOT, "package.json"), "utf8"),
    );
    for (const crate of [
      "scripts/architecture/native",
      "packages/workflow/native/workflow-parser",
    ]) {
      const manifest = readFileSync(path.join(REPOSITORY_ROOT, crate, "Cargo.toml"), "utf8");
      const { dependencies } = Bun.TOML.parse(manifest) as {
        dependencies: Record<string, string | { version: string }>;
      };
      const versions = Object.entries(dependencies)
        .filter(([name]) => name.startsWith("tsrs_"))
        .map(([, found]) => (typeof found === "string" ? found : found.version));

      expect(new Set(versions)).toEqual(new Set([`=${devDependencies.tsrs}`]));
    }
  });

  test("requires the manifest to exactly match discovered Bun workspaces", () => {
    expect(
      compareWorkspaceInventory(
        ["apps/core", "packages/utils", "packages/new-workspace"],
        ["apps/core", "apps/removed-workspace", "packages/utils", "packages/utils"],
      ),
    ).toEqual({
      duplicateManifestRoots: ["packages/utils"],
      missingManifestRoots: ["apps/removed-workspace"],
      unmanifestedRoots: ["packages/new-workspace"],
    });
    expect(
      compareWorkspaceInventory(["apps/core", "packages/utils"], ["packages/utils", "apps/core"]),
    ).toEqual({
      duplicateManifestRoots: [],
      missingManifestRoots: [],
      unmanifestedRoots: [],
    });
    expect(() =>
      assertWorkspaceInventoryMatches(
        ["apps/core", "packages/new-workspace"],
        ["apps/core", "apps/removed-workspace"],
      ),
    ).toThrow(
      "Unmanifested Bun workspaces: packages/new-workspace. Add them to scripts/architecture/manifest.ts before scanning.",
    );
  });

  test("fingerprints tolerate line movement and unrelated surrounding edits", async () => {
    const assertion = [
      "export function decode(input: unknown) {",
      "  return input as { id: string };",
      "}",
    ];
    const before = await programFindings("architecture/no-unknown-assertion", {
      "a.ts": assertion.join("\n"),
    });
    const after = await programFindings("architecture/no-unknown-assertion", {
      "a.ts": ["const unrelated = 1;", "", "", ...assertion].join("\n"),
    });

    expect(before).toHaveLength(1);
    expect(after[0]?.location?.line).toBe(5);
    expect(after.map(({ fingerprint }) => fingerprint)).toEqual(
      before.map(({ fingerprint }) => fingerprint),
    );
  });

  test("fingerprints separate same-named symbols across modules and classes", async () => {
    const source = ["Left", "Right"]
      .map(
        (name) =>
          `export class ${name} { decode(input: unknown) { return input as { id: string }; } }`,
      )
      .join("\n");
    const findings = await programFindings("architecture/no-unknown-assertion", {
      "same.ts": source,
      "other.ts": source,
    });

    expect(findings).toHaveLength(4);
    expect(new Set(findings.map(({ fingerprint }) => fingerprint)).size).toBe(4);
  });

  test("judges each workspace of a manifest as it would on its own", async () => {
    const manifest = {
      version: 1,
      workspaces: [
        { ...BASE_WORKSPACE, name: "fixture-a", ruleZones: PERMANENT_RULE_ZONES },
        { ...BASE_WORKSPACE, name: "fixture-b", ruleZones: PERMANENT_RULE_ZONES },
      ],
    } satisfies ArchitectureManifest;
    const analyses = planWorkspaceAnalyses(REPOSITORY_ROOT, manifest);
    const together = await analyzeWorkspaces(REPOSITORY_ROOT, analyses);
    const alone = await Promise.all(
      analyses.map((analysis) => analyzeWorkspaces(REPOSITORY_ROOT, [analysis])),
    );

    expect(together).toEqual(alone.flat());
    expect(
      together.map((outcome) => "findings" in outcome && outcome.findings.length > 50),
    ).toEqual([true, true]);
  });

  test("reports the same findings in the same order from any number of checkers", async () => {
    const workspace = {
      ...BASE_WORKSPACE,
      ruleZones: PERMANENT_RULE_ZONES,
    } satisfies WorkspaceArchitecture;
    const whole = await analyze(workspace, { checkers: 1 });

    expect(whole.length).toBeGreaterThan(50);
    expect(await analyze(workspace, { checkers: 3 })).toEqual(whole);
    expect(await analyze(workspace, { checkers: 16 })).toEqual(whole);
  });

  test("recognizes a catch mapper whose capture another checker finds", async () => {
    const library = {
      "../node_modules/better-result/package.json": JSON.stringify({ types: "index.d.ts" }),
      "../node_modules/better-result/index.d.ts": [
        "export interface Captured<Value, Failure> { value?: Value; error?: Failure }",
        "export declare const Result: {",
        "  try<Value, Failure>(options: {",
        "    try: () => Value;",
        "    catch: (cause: unknown) => Failure;",
        "  }): Captured<Value, Failure>;",
        "};",
      ].join("\n"),
      "a-mapper.ts": [
        "export function mapCause(cause: unknown): { readonly reason: string } {",
        "  return { reason: String(cause) };",
        "}",
      ].join("\n"),
    };
    const capture = [
      'import { Result } from "better-result";',
      'import { mapCause } from "./a-mapper";',
      "export const captured = Result.try({ try: () => 1, catch: mapCause });",
    ].join("\n");
    const count = (files: Readonly<Record<string, string>>): Promise<number> =>
      withProgramFixture(
        files,
        async ({ repositoryRoot, workspace }) =>
          (
            await analyze(
              {
                ...workspace,
                ruleZones: { "architecture/no-domain-unknown": [{ include: "**" }] },
              },
              { repositoryRoot, checkers: 2 },
            )
          ).length,
      );

    expect(await count(library)).toBe(1);
    expect(await count({ ...library, "b-capture.ts": capture })).toBe(0);
  });

  test("judges a switch over what recursive functions return", async () => {
    const files = {
      "value.ts": [
        "function choose(depth: number): string {",
        '  return depth ? choose(depth - 1) : "first";',
        "}",
        "export function read(): number {",
        "  switch (choose(1)) {",
        '    case "first":',
        "      return 1;",
        "  }",
        "  return 0;",
        "}",
      ].join("\n"),
      "property.ts": [
        "function even(depth: number): { kind: string } {",
        '  return depth ? odd(depth - 1) : { kind: "even" };',
        "}",
        "function odd(depth: number): { kind: string } {",
        '  return depth ? even(depth - 1) : { kind: "odd" };',
        "}",
        "export function read(): number {",
        "  switch (even(1).kind) {",
        '    case "even":',
        "      return 1;",
        "  }",
        "  return 0;",
        "}",
      ].join("\n"),
      "helper.ts": [
        "function direct(first: boolean) {",
        '  return first ? "first" : "second";',
        "}",
        "const indirect = (first: boolean) => (first ? direct(true) : direct(false));",
        "export function read(): number {",
        "  switch (indirect(true)) {",
        '    case "first":',
        "      return 1;",
        "  }",
        "  return 0;",
        "}",
      ].join("\n"),
    };
    const findings = await programFindings("architecture/closed-union-exhaustiveness", files);

    expect(findings.map(({ location }) => location?.file)).toEqual(["helper.ts"]);
  });

  test("judges JavaScript by its code and not by its JSDoc", async () => {
    const tsconfig = JSON.stringify({
      compilerOptions: {
        strict: true,
        target: "ESNext",
        module: "Preserve",
        moduleResolution: "bundler",
        noEmit: true,
        allowJs: true,
      },
    });
    const files = {
      "tsconfig.json": tsconfig,
      "cast.js": [
        "/** @param {any} input */",
        "export function decode(input) {",
        "  /** @type {unknown} */",
        "  const value = input;",
        "  return /** @type {{ id: string }} */ (value);",
        "}",
      ].join("\n"),
      "predicate.js": [
        "/**",
        " * @param {unknown} input",
        " * @returns {input is { id: string }}",
        " */",
        "export const isRecord = (input) => Boolean(input);",
      ].join("\n"),
      "callback.js": [
        "/** @type {{ read?: (input: unknown) => string }} */",
        "export const callbacks = {};",
      ].join("\n"),
      "map.js": [
        '/** @typedef {"first" | "second"} Kind */',
        "/** @type {Record<Kind, number>} */",
        "const sizes = { first: 1, second: 2 };",
        "/** @param {Kind} kind */",
        "export const size = (kind) => sizes[kind];",
      ].join("\n"),
    };
    const findings = await withProgramFixture(files, ({ repositoryRoot, workspace }) =>
      analyze({ ...workspace, ruleZones: PERMANENT_RULE_ZONES }, { repositoryRoot }),
    );

    expect(
      findings
        .map(({ rule, location }) => `${location?.file}:${location?.line} ${rule}`)
        .toSorted(),
    ).toEqual([
      "map.js:3 architecture/closed-union-map-exhaustiveness",
      "predicate.js:5 architecture/no-domain-unknown",
      "predicate.js:5 architecture/no-unknown-member-read",
    ]);
  });

  test.each([
    "Cargo.toml",
    "Cargo.lock",
    "rust-toolchain.toml",
    "src/main.rs",
    "src/nested/added.rs",
  ])("builds the analyzer again after a change to %s", (file) => {
    const crate = mkdtempSync(path.join(tmpdir(), "lilac-architecture-crate-"));
    try {
      for (const source of ["Cargo.toml", "Cargo.lock", "rust-toolchain.toml", "src"]) {
        cpSync(path.join(import.meta.dir, "native", source), path.join(crate, source), {
          recursive: true,
        });
      }
      const before = sourcesDigest(crate);
      expect(before).toBe(sourcesDigest());

      mkdirSync(path.dirname(path.join(crate, file)), { recursive: true });
      appendFileSync(path.join(crate, file), "\n");
      expect(sourcesDigest(crate)).not.toBe(before);
    } finally {
      rmSync(crate, { recursive: true, force: true });
    }
  });

  describe("findings cache", () => {
    const declares = (type: string): string => `export declare const value: ${type};`;
    const record = "{ readonly id: string }";
    const files = {
      "consumer.ts": [
        'import { value } from "../shared/dependency";',
        'import { linked } from "@fixture/linked";',
        `export const first = value as ${record};`,
        `export const second = linked as ${record};`,
      ].join("\n"),
      "../shared/dependency/index.ts": declares(record),
      ...Object.fromEntries(
        [
          ["a", record],
          ["b", "unknown"],
        ].map(([name, type]) => [
          `../packages/${name}/node_modules/peer/index.d.ts`,
          `export type Peer = ${type};`,
        ]),
      ),
      "../packages/a/package.json": JSON.stringify({ types: "index.ts" }),
      "../packages/a/index.ts":
        'import type { Peer } from "peer";\nexport declare const linked: Peer;',
    };
    const changeDependency = (workspaceRoot: string): void =>
      writeFileSync(path.join(workspaceRoot, "../shared/dependency/index.ts"), declares("unknown"));
    const assertionRule = { "architecture/no-unknown-assertion": [{ include: "**" }] } as const;

    async function withCachedFixture(
      run: (fixture: {
        readonly repositoryRoot: string;
        readonly workspace: WorkspaceArchitecture;
        readonly workspaceRoot: string;
        readonly cacheFile: string;
        readonly analyzeWith: (
          cacheFile?: string,
          workspace?: Partial<WorkspaceArchitecture>,
        ) => Promise<readonly ArchitectureDiagnostic[]>;
      }) => Promise<void>,
    ): Promise<void> {
      await withProgramFixture(files, async ({ repositoryRoot, workspaceRoot, workspace }) => {
        // Both packages share their files, as Bun links one package for two sets of peers.
        for (const file of ["package.json", "index.ts"]) {
          linkSync(
            path.join(repositoryRoot, "packages/a", file),
            path.join(repositoryRoot, "packages/b", file),
          );
        }
        mkdirSync(path.join(workspaceRoot, "node_modules/@fixture"), { recursive: true });
        symlinkSync(
          "../../../packages/a",
          path.join(workspaceRoot, "node_modules/@fixture/linked"),
          "dir",
        );
        symlinkSync("../shared/later.ts", path.join(workspaceRoot, "later.ts"));
        const cacheFile = path.join(repositoryRoot, "findings.json");
        const analyzeWith = (file?: string, changes: Partial<WorkspaceArchitecture> = {}) =>
          analyze(
            { ...workspace, ruleZones: assertionRule, ...changes },
            { repositoryRoot, cacheFile: file },
          );
        // Files as new as the first run are not cached until the second.
        expect(await analyzeWith(cacheFile)).toEqual([]);
        expect(await analyzeWith(cacheFile)).toEqual([]);
        expect(existsSync(cacheFile)).toBeTrue();
        await run({ repositoryRoot, workspace, workspaceRoot, cacheFile, analyzeWith });
      });
    }

    test("is reused while nothing changes, and replaced when it cannot be read", async () => {
      await withCachedFixture(async ({ cacheFile, analyzeWith }) => {
        const saved = statSync(cacheFile, { bigint: true }).ino;
        await analyzeWith(cacheFile);
        expect(statSync(cacheFile, { bigint: true }).ino).toBe(saved);

        writeFileSync(cacheFile, "{");
        expect(await analyzeWith(cacheFile)).toEqual([]);
        expect(JSON.parse(readFileSync(cacheFile, "utf8")).entries).toHaveLength(1);
      });
    });

    test("keeps findings as the analyzer reported them", async () => {
      await withCachedFixture(async ({ workspaceRoot, cacheFile, analyzeWith }) => {
        changeDependency(workspaceRoot);
        const findings = await analyzeWith();
        expect(findings).toHaveLength(1);
        for (let run = 0; run < 3; run += 1) expect(await analyzeWith(cacheFile)).toEqual(findings);
      });
    });

    test.each<readonly [change: string, apply: (workspaceRoot: string) => void]>([
      ["an edited dependency", changeDependency],
      [
        "a new production file",
        (root) =>
          writeFileSync(
            path.join(root, "new.ts"),
            `export const read = (input: unknown) => input as ${record};`,
          ),
      ],
      [
        "a new file that an import now resolves to",
        (root) => writeFileSync(path.join(root, "../shared/dependency.ts"), declares("unknown")),
      ],
      [
        "a target for a link that led nowhere",
        (root) =>
          writeFileSync(
            path.join(root, "../shared/later.ts"),
            `export const read = (input: unknown) => input as ${record};`,
          ),
      ],
      [
        "a package link to other dependencies",
        (root) => {
          const link = path.join(root, "node_modules/@fixture/linked");
          rmSync(link);
          symlinkSync("../../../packages/b", link, "dir");
        },
      ],
      [
        "compiler options that resolve an import elsewhere",
        (root) => {
          const tsconfig = path.join(root, "tsconfig.json");
          const config = JSON.parse(readFileSync(tsconfig, "utf8"));
          config.compilerOptions.paths = { "@fixture/linked": ["../packages/b/index.ts"] };
          writeFileSync(tsconfig, JSON.stringify(config));
        },
      ],
    ])("notices %s", async (_, apply) => {
      await withCachedFixture(async ({ workspaceRoot, cacheFile, analyzeWith }) => {
        apply(workspaceRoot);
        expect(await analyzeWith(cacheFile)).toHaveLength(1);
        expect(await analyzeWith(cacheFile)).toEqual(await analyzeWith());
      });
    });

    test("notices a change to a file that two workspaces share", async () => {
      await withCachedFixture(async ({ repositoryRoot, workspace, workspaceRoot, cacheFile }) => {
        const analyses = planWorkspaceAnalyses(repositoryRoot, {
          version: 1,
          workspaces: ["first", "second"].map((name) => ({
            ...workspace,
            name,
            ruleZones: assertionRule,
            exceptionAdapters: [] as const,
          })),
        });
        const count = async (): Promise<readonly number[]> =>
          (await analyzeWorkspaces(repositoryRoot, analyses, { cacheFile })).map((outcome) =>
            "findings" in outcome ? outcome.findings.length : -1,
          );

        expect(await count()).toEqual([0, 0]);
        changeDependency(workspaceRoot);
        expect(await count()).toEqual([1, 1]);
      });
    });

    test("notices a package directory that now leads elsewhere", async () => {
      const declaration = "export declare function subscribeTopic(): void;";
      const files = {
        "../new/api/index.ts": declaration,
        "../old/api/index.ts": declaration,
        "consumer.ts": [
          'import { subscribeTopic } from "../new/api";',
          "export function consume(): void {",
          "  subscribeTopic();",
          "}",
        ].join("\n"),
      };
      await withProgramFixture(files, async ({ repositoryRoot, workspace }) => {
        const packages = path.join(repositoryRoot, "packages");
        const cacheFile = path.join(repositoryRoot, "findings.json");
        const analyzeLinked = () =>
          analyze(workspace, {
            repositoryRoot,
            cacheFile,
            analysis: {
              packageRoots: [
                { packageName: "@fixture/linked-api", root: path.join(packages, "api") },
              ],
              eventDeliveryApiPackages: ["@fixture/linked-api"],
            },
          });
        symlinkSync("old", packages, "dir");
        expect(await analyzeLinked()).toEqual([]);
        expect(await analyzeLinked()).toEqual([]);
        expect(existsSync(cacheFile)).toBeTrue();

        rmSync(packages);
        symlinkSync("new", packages, "dir");
        await expect(analyzeLinked()).rejects.toThrow(
          "consumer.ts#consume calls @fixture/linked-api#subscribeTopic.",
        );
      });
    });

    test("notices a changed policy", async () => {
      await withCachedFixture(async ({ workspaceRoot, cacheFile, analyzeWith }) => {
        changeDependency(workspaceRoot);
        await analyzeWith(cacheFile);
        expect(await analyzeWith(cacheFile)).toHaveLength(1);
        expect(await analyzeWith(cacheFile, { ruleZones: {} })).toEqual([]);
      });
    });
  });

  test("writes findings as ordered lines and tells clean workspaces apart", async () => {
    const check = async (
      root: string,
    ): Promise<{ readonly hasFindings: boolean; readonly lines: string[] }> => {
      const lines: string[] = [];
      const workspaces = workspaceRunnerFixtureManifest.workspaces.filter((workspace) =>
        workspace.root.endsWith(root),
      );
      const manifest = { version: 1, workspaces } satisfies ArchitectureManifest;
      const outcomes = await analyzeWorkspaces(
        REPOSITORY_ROOT,
        planWorkspaceAnalyses(REPOSITORY_ROOT, manifest),
      );
      const hasFindings = reportOutcomes(manifest, outcomes, { findings: [] }, (line) =>
        lines.push(line),
      );
      return { hasFindings, lines };
    };

    expect(await check("/clean")).toEqual({ hasFindings: false, lines: [] });

    const assertions = await check("/findings");
    expect(assertions.hasFindings).toBeTrue();
    const identities = assertions.lines.map((line) => {
      expect(line).toMatch(
        /^fixture-findings\/fixture\.ts:\d+:\d+ error architecture\/no-unknown-assertion: /,
      );
      const fingerprint = line.match(
        /\[arch-v2\|workspace=([^|]+)\|rule=([^|]+)\|identity=([^|]+)\|sha256=([0-9a-f]{64})\]$/,
      );
      expect(fingerprint?.[1]).toBe("fixture-findings");
      expect(decodeURIComponent(fingerprint?.[2] ?? "")).toBe("architecture/no-unknown-assertion");
      return decodeURIComponent(fingerprint?.[3] ?? "");
    });
    expect(identities).toEqual([
      "fixture.ts#firstProjection[AsExpression]@1",
      "fixture.ts#secondProjection[AsExpression]@1",
    ]);

    const branching = await check("/manual-result");
    expect(branching.hasFindings).toBeTrue();
    expect(branching.lines[0]).toMatch(
      /^fixture-manual-result\/fixture\.ts:\d+:\d+ error architecture\/no-manual-result-branching: /,
    );
    expect(branching.lines.join("\n")).toContain("reconstructs both Result branch envelopes");
  });

  test("fails after the other workspaces' findings when one cannot be judged", async () => {
    const manifest = {
      version: 1,
      workspaces: [
        { ...BASE_WORKSPACE, name: "fixture-missing", tsconfig: "missing/tsconfig.json" },
        { ...BASE_WORKSPACE, name: "fixture-judged" },
      ].map((workspace) => ({ ...workspace, ruleZones: PERMANENT_RULE_ZONES })),
    } satisfies ArchitectureManifest;
    const lines: string[] = [];

    await expect(
      checkArchitecture(REPOSITORY_ROOT, manifest, (line) => lines.push(line)),
    ).rejects.toThrow(
      "Architecture analysis of fixture-missing failed: TypeScript cannot safely analyze fixture-missing",
    );
    const judged = lines.filter((line) => line.includes(" error architecture/"));
    expect(judged.length).toBeGreaterThan(50);
    expect(judged.every((line) => line.startsWith("fixture-judged/"))).toBeTrue();
  });
});
