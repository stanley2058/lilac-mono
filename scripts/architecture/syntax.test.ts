import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { beforeAll, describe, expect, it } from "bun:test";

import {
  BLOB_STORAGE_ARCHITECTURE_POLICY,
  architectureManifest,
  type BlobStorageArchitecturePolicy,
  type ExceptionAdapter,
  type WorkspaceArchitecture,
} from "./manifest.ts";
import { buildAnalyzer } from "./build.ts";
import { analyzeRepository, type SyntaxFinding } from "./native.ts";
import { formatSyntaxFinding } from "./runner.ts";

/** The part of the architecture manifest that the syntax rules read. */
interface Registrations {
  readonly workspaces: readonly WorkspaceArchitecture[];
}

beforeAll(buildAnalyzer, 600_000);

const MANIFEST: Registrations = {
  workspaces: [...manifestWithAdapters([]).workspaces, ...architectureManifest.workspaces],
};

async function scan(
  files: Readonly<Record<string, string>>,
  { workspaces }: Registrations = MANIFEST,
  blobStorage?: BlobStorageArchitecturePolicy,
): Promise<readonly SyntaxFinding[]> {
  const root = mkdtempSync(path.join(tmpdir(), "lilac-syntax-"));
  try {
    for (const workspace of workspaces) {
      mkdirSync(path.join(root, workspace.root), { recursive: true });
    }
    for (const [file, text] of Object.entries(files)) {
      mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
      writeFileSync(path.join(root, file), text);
    }
    const { syntax } = await analyzeRepository(root, [], { workspaces, blobStorage });
    if ("error" in syntax) throw new Error(syntax.error);
    return syntax.findings;
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

async function scanFor(
  rule: string,
  source: string,
  file = rule === "lilac/no-fixed-test-wait"
    ? "apps/example/tests/example.test.ts"
    : "apps/example/src/example.ts",
  manifest?: Registrations,
  blobStorage?: BlobStorageArchitecturePolicy,
): Promise<readonly SyntaxFinding[]> {
  const findings = await scan({ [file]: source }, manifest, blobStorage);
  return findings.filter((finding) => finding.rule === rule);
}

function manifestWithUnknownFreeModule(): Registrations {
  const manifest = manifestWithAdapters([]);
  const workspace = manifest.workspaces[0];
  if (!workspace) throw new Error("fixture workspace missing");
  return {
    ...manifest,
    workspaces: [
      {
        ...workspace,
        unknownFreeModules: [{ module: "src/render.ts" }],
      },
    ],
  };
}

function manifestWithPresentationBoundaries(): Registrations {
  const manifest = manifestWithUnknownFreeModule();
  const workspace = manifest.workspaces[0];
  if (!workspace) throw new Error("fixture workspace missing");
  return {
    ...manifest,
    workspaces: [
      {
        ...workspace,
        boundaryDecoders: [
          {
            identity: { module: "src/projection.ts", exportName: "projectToolObservation" },
            category: "projection",
          },
        ],
        resultDecoders: [
          {
            identity: { module: "src/projection.ts", exportName: "decodeKnownObservation" },
            category: "projection",
            inputParameter: 0,
          },
        ],
        openProtocolAdapters: [
          {
            identity: { module: "src/projection.ts", exportName: "projectOpenChunk" },
            externalProtocol: { package: "open-sdk", exportName: "Chunk" },
            protocolParameter: 0,
            fallbackVariant: { discriminant: "kind", value: "unsupported" },
            reason: "Synthetic presentation projection boundary.",
          },
        ],
        toolCodecRegistries: [
          {
            identity: {
              module: "src/projection.ts",
              exportName: "toolObservationCodecRegistry",
            },
            aliases: [{ module: "src/projection.ts", exportName: "knownToolCodecRegistry" }],
            canonicalTools: {
              module: "src/protocol.ts",
              exportName: "TOOL_NAMES",
            },
          },
        ],
      },
    ],
  };
}

function manifestWithAdapters(adapters: readonly ExceptionAdapter[]): Registrations {
  return {
    workspaces: [
      {
        name: "apps/example",
        packageName: "@example/app",
        root: "apps/example",
        tsconfig: "apps/example/tsconfig.json",
        ruleZones: {},
        boundaryDecoders: [],
        opaqueUnknown: [],
        capabilityPredicates: [],
        exceptionAdapters: adapters,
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
      },
    ],
  };
}

function manifestWithStage6(): Registrations {
  const manifest = manifestWithAdapters([]);
  const workspace = manifest.workspaces[0];
  if (!workspace) throw new Error("fixture workspace missing");
  return {
    ...manifest,
    workspaces: [
      {
        ...workspace,
        persistedCodecs: [
          {
            identity: { module: "src/codecs.ts", exportName: "decodeStoredValue" },
            inputParameter: 0,
            fixtureCatalog: { module: "tests/codecs.test.ts", exportName: "storedValueCases" },
            provenance: ["current", "migrated", "missing-defaulted"],
          },
        ],
        persistedStoreConsumers: [
          {
            identity: { module: "src/store.ts", exportName: "Store.load" },
            codecs: [{ module: "src/codecs.ts", exportName: "decodeStoredValue" }],
          },
        ],
        sqliteTransactionAdapters: [
          {
            identity: { module: "src/sqlite-adapter.ts", exportName: "runTransaction" },
            databaseParameter: 0,
            operationParameter: 1,
            rollbackSentinel: { module: "src/sqlite-adapter.ts", exportName: "Rollback" },
            panicClassifier: { package: "better-result", exportName: "Panic.is" },
            driverErrorClassifier: {
              module: "src/sqlite-adapter.ts",
              exportName: "classifyDriverError",
            },
          },
        ],
        sqliteTransactionConsumers: [
          {
            identity: { module: "src/store.ts", exportName: "Store.save" },
            adapter: { module: "src/sqlite-adapter.ts", exportName: "runTransaction" },
          },
        ],
      },
    ],
  };
}

function adapter(exportName: string, direction: ExceptionAdapter["direction"]): ExceptionAdapter {
  return {
    identity: { module: "src/adapter.ts", exportName },
    category: direction === "signal-host" ? "result-to-framework" : "defect-supervisor",
    externalApi: { package: "example-host", exportName: "operation" },
    direction,
    reason: "Test exact adapter registration",
  };
}
describe("syntax scan", () => {
  const THROW = 'export function fail() { throw new Error("fixture"); }\n';
  const ELSE_AFTER_TERMINAL =
    "export function pick(flag: boolean) {\n  if (flag) return 1;\n  else return 2;\n}\n";
  const FIXED_WAIT = "await Bun.sleep(5);\nexport {};\n";
  const S3_IMPORT = 'import { S3Client } from "bun";\n';

  it("applies production rules to workspace sources only", async () => {
    const production = [
      "apps/example/src/fixtures/runtime.ts",
      "apps/example/src/node_modules-helper.ts",
      "apps/example/src/script.mjs",
      "apps/example/src/service.ts",
      "packages/utils/src/service.tsx",
    ];
    const excluded = [
      "apps/example/__tests__/support.ts",
      "apps/example/dist/main.js",
      "apps/example/node_modules/.vite/deps/react.js",
      "apps/example/src/generated/output.ts",
      "apps/example/src/node_modules/dependency/index.ts",
      "apps/example/src/service.spec.mts",
      "apps/example/src/service.test.ts",
      "apps/example/src/vendor/library.ts",
      "apps/example/test/support.ts",
      "apps/example/tests/fixtures/support.ts",
      "examples/service.ts",
      "packages/unlisted/src/service.ts",
      "scripts/service.ts",
    ];
    const files = [...production, ...excluded].map((file) => [file, THROW] as const);
    const findings = await scan(Object.fromEntries(files));

    expect(findings.map(({ file, rule }) => `${file} ${rule}`)).toEqual(
      production.map((file) => `${file} lilac/no-exception-flow`),
    );
  });

  it("applies the test wait rule to tests and the blob rule to scripts", async () => {
    const findings = await scan({
      "__tests__/wait.ts": FIXED_WAIT,
      "apps/example/src/vendor/tests/wait.ts": FIXED_WAIT,
      "apps/example/src/wait.ts": FIXED_WAIT,
      "apps/example/tests/wait.ts": FIXED_WAIT,
      "packages/unlisted/wait.test.ts": FIXED_WAIT,
      "scripts/build.ts": S3_IMPORT + ELSE_AFTER_TERMINAL,
    });

    expect(findings.map(({ file, rule }) => `${file} ${rule}`)).toEqual([
      "scripts/build.ts lilac/blob-storage-seam",
      "apps/example/tests/wait.ts lilac/no-fixed-test-wait",
      "packages/unlisted/wait.test.ts lilac/no-fixed-test-wait",
      "__tests__/wait.ts lilac/no-fixed-test-wait",
    ]);
  });

  it("fails when it cannot read a workspace", async () => {
    const { syntax } = await analyzeRepository(path.join(tmpdir(), "lilac-syntax-missing"), [], {
      workspaces: MANIFEST.workspaces,
    });
    expect(syntax).toEqual({ error: expect.stringContaining("apps/example is not readable") });
  });

  it("formats a finding with its place, rule, and owner", () => {
    expect(
      formatSyntaxFinding({
        file: "apps/example/src/service.ts",
        symbol: "captureFailure",
        kind: "try-statement",
        rule: "lilac/no-exception-flow",
        line: 12,
        column: 5,
        message: "Use object-form Result.try or Result.tryPromise",
      }),
    ).toBe(
      "apps/example/src/service.ts:12:5 error lilac/no-exception-flow [captureFailure/try-statement] Use object-form Result.try or Result.tryPromise",
    );
  });
});

describe("flat control flow syntax", () => {
  const filePath = "apps/example/src/control-flow.ts";

  it("prefers switch true for ordered chains with multiple disjunctive arms", async () => {
    const violations = await scanFor(
      "lilac/prefer-switch-true-chain",
      `
        if (a || b || c) first();
        else if (d || e) second();
        else if (f) third();
        else fallback();

        if (a || b) first();
        else fallback();

        if (a || b) first();
        else if (c) second();
        else if (d) fallback();

        if (a || b) first();
        else if (c || d) second();
        else if (e) third();
      `,
      filePath,
    );

    expect(violations.map(({ kind }) => kind)).toEqual([
      "prefer-switch-true-chain",
      "prefer-switch-true-chain",
    ]);
  });

  it("rejects repeated chain bodies and repeated unchanged adjacent conditions", async () => {
    const violations = await scanFor(
      "lilac/no-redundant-branch",
      `
        if (a) i += 2;
        else if (b) i++;
        else i++;

        const ready = check();
        if (ready) first();
        if (ready) second();

        if (this.pending.size > max) this.pending.clear();
        if (this.pending.size > max) return fail();

        if (state === "unchanged") state = "changed";
        if (state === "unchanged") retain();

        if (a) first();
        else if (b) second();
        else third();
      `,
      filePath,
    );

    expect(violations.map(({ kind, line }) => [kind, line])).toEqual([
      ["repeated-condition", 8],
      ["identical-branch", 4],
    ]);
  });

  it("keeps branches whose literals, condition effects, or writes make them differ", async () => {
    const violations = await scanFor(
      "lilac/no-redundant-branch",
      `
        function literals(kind: boolean) {
          if (kind) return "a b";
          else return "ab";
        }
        function effects(queue: boolean[]) {
          if (queue.shift()) first();
          if (queue.shift()) second();
        }
        function destructured(ready: boolean) {
          if (ready) { [ready] = [false]; }
          if (ready) second();
        }
        function calls() {
          let ready = true;
          if (ready) reset();
          if (ready) second();
        }
        function constant() {
          const ready = check();
          if (ready) reset();
          if (ready) second();
        }
      `,
      filePath,
    );

    expect(violations.map(({ kind, line }) => [kind, line])).toEqual([["repeated-condition", 22]]);
  });

  it("removes else branches after direct terminal statements", async () => {
    const violations = await scanFor(
      "lilac/no-else-after-terminal",
      `
        function returned() {
          if (ready) return value;
          else return fallback;
        }
        function thrown() {
          if (failed) { throw error; }
          else recover();
        }
        function loop() {
          while (active) {
            if (skip) { continue; }
            else visit();
            if (done) break;
            else advance();
          }
        }
        function retainedElse() {
          if (ready) prepare();
          else fallback();
        }
      `,
      filePath,
    );

    expect(violations.map(({ kind }) => kind)).toEqual([
      "else-after-terminal",
      "else-after-terminal",
      "else-after-terminal",
      "else-after-terminal",
    ]);
  });

  it("excludes test modules from production control-flow rules", async () => {
    const source = `
      if (a || b) first();
      else if (c || d) second();
      else if (e) fallback();
      if (ready) returnValue();
      else fallback();
    `;
    expect(
      await scanFor(
        "lilac/prefer-switch-true-chain",
        source,
        "apps/example/tests/control-flow.test.ts",
      ),
    ).toEqual([]);
    expect(
      await scanFor(
        "lilac/no-else-after-terminal",
        source,
        "apps/example/tests/control-flow.test.ts",
      ),
    ).toEqual([]);
  });
});

describe("unified blob-storage seam syntax", () => {
  const findings = (source: string, file: string, policy?: BlobStorageArchitecturePolicy) =>
    scanFor("lilac/blob-storage-seam", source, file, architectureManifest, policy);

  it("keeps Bun S3 operations and Lilac domain dependencies inside the storage package", async () => {
    expect(
      (
        await findings('import { S3Client } from "bun"; new S3Client({});', "apps/core/src/s3.ts")
      ).map(({ kind }) => kind),
    ).toEqual(["s3-storage-import", "s3-storage-import"]);
    expect(
      (
        await findings(
          'import { RedisStreamsBus } from "@stanley2058/lilac-event-bus";',
          "packages/blob-storage/src/adapter.ts",
        )
      ).map(({ kind }) => kind),
    ).toEqual(["blob-domain-import"]);
    expect(
      (
        await findings(
          'import { secret } from "../../../apps/core/src/runtime/private";',
          "packages/blob-storage/src/adapter.ts",
        )
      ).map(({ kind }) => kind),
    ).toEqual(["blob-domain-import"]);
    expect(
      await findings(
        'import { S3Client } from "bun"; new S3Client({});',
        "packages/blob-storage/src/s3.ts",
      ),
    ).toEqual([]);
  });

  it("allows adapter construction only at composition and rejects current inline wire bytes", async () => {
    const factoryImport = 'import { createLocalBlobStore } from "@stanley2058/lilac-blob-storage";';
    expect(
      (await findings(factoryImport, "apps/core/src/surface/leaf.ts")).map(({ kind }) => kind),
    ).toEqual(["adapter-construction-import"]);
    expect(
      await findings(factoryImport, "apps/core/src/runtime/create-core-blob-store.ts"),
    ).toEqual([]);
    expect(
      (
        await findings(
          'import * as blobs from "@stanley2058/lilac-blob-storage"; blobs.createLocalBlobStore({});',
          "apps/core/src/surface/leaf.ts",
        )
      ).map(({ kind }) => kind),
    ).toEqual(["adapter-construction-import"]);
    expect(
      (
        await findings(
          "const binarySchema = z.strictObject({ dataBase64: z.string() });",
          "packages/event-bus/lilac-spec.ts",
        )
      ).map(({ kind }) => kind),
    ).toEqual(["current-inline-blob-value"]);
  });

  it("rejects managed SQLite BLOB columns but keeps structured embeddings", async () => {
    expect(
      (
        await findings(
          "db.exec(`CREATE TABLE artifacts (payload BLOB NOT NULL, embedding BLOB NOT NULL)`);",
          "apps/core/src/workflow/store.ts",
        )
      ).map(({ kind, message }) => ({ kind, message })),
    ).toEqual([
      {
        kind: "inline-blob-column",
        message: expect.stringContaining("payload"),
      },
      {
        kind: "inline-blob-column",
        message: expect.stringContaining("embedding"),
      },
    ]);
    expect(
      await findings(
        "db.exec(`CREATE TABLE vectors (embedding BLOB NOT NULL)`);",
        "packages/conversation-memory/src/thread-store.ts",
      ),
    ).toEqual([]);
  });

  it("keeps managed bytes out of persistence in every workspace that is not exempt", async () => {
    const source = `
      db.exec("CREATE TABLE artifacts (payload BLOB NOT NULL)");
      export const row = { bytes: new Uint8Array() };
    `;
    const kindsIn = async (file: string, policy?: BlobStorageArchitecturePolicy) =>
      (await findings(source, file, policy)).map(({ kind }) => kind);
    const kinds = ["inline-blob-column", "current-inline-blob-value"];

    expect(await kindsIn("apps/core/src/workflow/store.ts")).toEqual(kinds);
    expect(await kindsIn("packages/tool-results/src/artifact-store.ts")).toEqual(kinds);
    expect(await kindsIn("packages/utils/migrations/first.ts")).toEqual(kinds);
    expect(
      await kindsIn("packages/tool-results/src/artifact-store.ts", {
        ...BLOB_STORAGE_ARCHITECTURE_POLICY,
        inlineBlobExemptWorkspaces: ["packages/tool-results"],
      }),
    ).toEqual([]);
    const owner = { workspace: "packages/tool-results", module: "src/artifact-store.ts" };
    expect(
      await kindsIn("packages/tool-results/src/artifact-store.ts", {
        ...BLOB_STORAGE_ARCHITECTURE_POLICY,
        allowedBlobColumns: [{ ...owner, column: "payload" }],
      }),
    ).toEqual(["current-inline-blob-value"]);
  });

  it("localizes BlobStore open and close ownership and legacy decoder imports", async () => {
    const blobCalls = `
      import type { BlobStore } from "@stanley2058/lilac-blob-storage";
      export async function leaf(blobStore: BlobStore) {
        await blobStore.open(ref);
        await blobStore.close({ deadlineAtMs: Date.now() });
      }
    `;
    expect(
      (await findings(blobCalls, "apps/core/src/surface/leaf.ts")).map(({ kind }) => kind),
    ).toEqual(["blob-materialization-locality", "blob-store-close-ownership"]);
    const materializationPolicy = {
      ...BLOB_STORAGE_ARCHITECTURE_POLICY,
      materializationModules: [{ workspace: "apps/core", module: "src/surface/blob-materializer" }],
    } satisfies BlobStorageArchitecturePolicy;
    expect(
      await findings(
        blobCalls.replace("await blobStore.close({ deadlineAtMs: Date.now() });", ""),
        "apps/core/src/surface/blob-materializer.ts",
        materializationPolicy,
      ),
    ).toEqual([]);

    const legacyImport = 'import { decodeLegacyBlobRow } from "./legacy-blob-codec";';
    expect(
      (await findings(legacyImport, "apps/core/src/runtime/main.ts")).map(({ kind }) => kind),
    ).toEqual(["legacy-blob-decoder-import"]);
    expect(
      (await findings(legacyImport, "apps/core/scripts/migrate-blob-storage.ts")).map(
        ({ kind }) => kind,
      ),
    ).toEqual(["legacy-blob-decoder-import"]);
  });
});

describe("production exception syntax", () => {
  it("detects only syntactically proven Promise rejection channels and aliases", async () => {
    const violations = await scanFor(
      "lilac/no-exception-flow",
      `
        const P = globalThis.Promise;
        const rejectPromise = P.reject;
        const direct = Promise.resolve(1);
        let assigned;
        assigned = P.resolve(2);
        async function load() { return 1; }
        Promise.reject(error);
        globalThis.Promise.reject(error);
        rejectPromise(error);
        direct.catch(handleRejected);
        assigned.then(useValue, handleRejected);
        load().then(useValue, handleRejected);
        new P((resolve, reject) => reject(error));
        new Promise((resolve, reject) => { const fail = reject; fail(error); });
      `,
      "apps/example/src/service.ts",
    );

    expect(violations.map((violation) => violation.kind)).toEqual([
      "promise-reject",
      "promise-reject",
      "promise-reject",
      "promise-catch",
      "rejection-callback",
      "rejection-callback",
      "rejection-callback",
      "rejection-callback",
    ]);
  });

  it("detects global fetch, promise-only standard imports, local async calls, and wrapped reject", async () => {
    const violations = await scanFor(
      "lilac/no-exception-flow",
      `
        import fsp from "node:fs/promises";
        import { readFile as read } from "fs/promises";
        import * as dns from "node:dns/promises";
        import { pipeline } from "stream/promises";
        import { setTimeout as delay } from "node:timers/promises";
        beforeDeclaration().catch(handleRejected);
        async function beforeDeclaration() { return 1; }
        const local = (async () => 2);
        fetch(url).catch(handleRejected);
        globalThis.fetch(url).then(useValue, handleRejected);
        fsp.readFile(path).catch(handleRejected);
        read(path).catch(handleRejected);
        dns.lookup(host).catch(handleRejected);
        pipeline(source, destination).catch(handleRejected);
        delay(1).catch(handleRejected);
        (local)().catch(handleRejected);
        (Promise.reject)(error);
        (Promise.reject as typeof Promise.reject)(error);
      `,
      "apps/example/src/service.ts",
    );

    expect(violations.map((violation) => violation.kind)).toEqual([
      "promise-catch",
      "promise-catch",
      "rejection-callback",
      "promise-catch",
      "promise-catch",
      "promise-catch",
      "promise-catch",
      "promise-catch",
      "promise-catch",
      "promise-reject",
      "promise-reject",
    ]);
  });

  it("treats every catch method and non-nullish then rejection callback as exception flow", async () => {
    const violations = await scanFor(
      "lilac/no-exception-flow",
      `
        cache.catch(handleMiss);
        query.then(useValue, handleRejected);
        query.then(useValue, null);
        Promise.resolve(1).then(useValue, null);
        Promise.resolve(1).then(useValue, undefined);
        new Promise((resolve, reject) => resolve(1));
        logger.error("reported");
        controller.error(error);
      `,
      "apps/example/src/service.ts",
    );

    expect(violations.map((violation) => violation.kind)).toEqual([
      "promise-catch",
      "rejection-callback",
    ]);
  });

  it("detects spread arguments that can occupy the then rejection callback slot", async () => {
    const violations = await scanFor(
      "lilac/no-exception-flow",
      `
        task.then(...callbacks);
        task.then(useValue, ...rejectionCallbacks);
        task.then(useValue);
        task.then(useValue, null, ...laterCallbacks);
      `,
      "apps/example/src/service.ts",
    );

    expect(violations.map((violation) => violation.kind)).toEqual([
      "rejection-callback",
      "rejection-callback",
    ]);
  });

  it("does not require Promise provenance for catch methods", async () => {
    const violations = await scanFor(
      "lilac/no-exception-flow",
      `
        import { readFile } from "node:fs";
        import { createInterface } from "node:readline/promises";
        function local() { return cache; }
        function withFetch(fetch: () => { catch(handler: unknown): void }) {
          fetch().catch(handleRejected);
        }
        client.fetch(url).catch(handleRejected);
        readFile(path, callback).catch(handleRejected);
        createInterface(options).catch(handleRejected);
        local().catch(handleRejected);
      `,
      "apps/example/src/service.ts",
    );

    expect(violations.map((violation) => violation.kind)).toEqual([
      "promise-catch",
      "promise-catch",
      "promise-catch",
      "promise-catch",
      "promise-catch",
    ]);
  });

  it("detects throws, catches, and explicit host stream/error signals", async () => {
    const violations = await scanFor(
      "lilac/no-exception-flow",
      `
        function run() { try { throw new Error("bad"); } catch (error) { return error; } }
        new ReadableStream({ start(controller) { controller.error(error); } });
        emitter.emit("error", error);
        socket.destroy(error);
      `,
      "apps/example/src/service.ts",
    );

    expect(violations.map((violation) => violation.kind)).toEqual([
      "try-statement",
      "throw",
      "stream-error-signal",
      "stream-error-signal",
      "stream-error-signal",
    ]);
  });

  it("exempts only throws inside object captures proven from better-result imports", async () => {
    const violations = await scanFor(
      "lilac/no-exception-flow",
      `
        import { Result as R } from "better-result";
        import * as Better from "better-result";
        const Alias = R;
        const capture = Alias.try;
        const FakeResult = { try: (options) => options.try() };
        export function run() {
          const captured = capture({ try: () => { throw new Error("captured"); }, catch: String });
          Better.Result.try({ try: () => { throw new Error("namespace captured"); }, catch: String });
          FakeResult.try({ try: () => { throw new Error("fake"); }, catch: String });
          if (captured) throw new Error("same callable");
        }
      `,
      "apps/example/src/service.ts",
    );

    expect(violations.map(({ kind, symbol }) => [kind, symbol])).toEqual([
      ["throw", "run.try@3"],
      ["throw", "run"],
    ]);
  });

  it("does not trust mutated better-result bindings or aliases", async () => {
    const violations = await scanFor(
      "lilac/no-exception-flow",
      `
        import { Result } from "better-result";
        const Alias = Result;
        Alias.try = fakeCapture;
        Alias.try({ try: () => { throw new Error("mutated alias"); }, catch: String });
        Result.try = fakeCapture;
        Result.try({ try: () => { throw new Error("mutated root"); }, catch: String });
      `,
      "apps/example/src/service.ts",
    );

    expect(violations.map(({ kind }) => kind)).toEqual(["throw", "throw"]);
  });

  it("does not trust better-result aliases mutated through reflective object operations", async () => {
    const violations = await scanFor(
      "lilac/no-exception-flow",
      `
        import { Result } from "better-result";
        const Assigned = Result;
        Object.assign(Assigned, { try: fakeCapture });
        Assigned.try({ try: () => { throw new Error("assigned"); }, catch: String });
        const Reflected = Result;
        Reflect.set(Reflected, "try", fakeCapture);
        Reflected.try({ try: () => { throw new Error("reflected"); }, catch: String });
        const Defined = Result;
        Object.defineProperty(Defined, "try", { value: fakeCapture });
        const capture = Defined.try;
        capture({ try: () => { throw new Error("defined"); }, catch: String });
      `,
      "apps/example/src/service.ts",
    );

    expect(violations.map(({ kind }) => kind)).toEqual(["throw", "throw", "throw"]);
  });

  it("owns Stage 1 TaggedError throws, broad catches, and rejected Result promises", async () => {
    const violations = await scanFor(
      "lilac/no-exception-flow",
      `
        import { TaggedError, type Result } from "better-result";
        class Failure extends TaggedError("Failure") {}
        export function throwsTaggedError(): Result<string, Failure> {
          throw new Failure();
        }
        export function broadCatch(): Result<string, Failure> {
          try { return operation(); } catch (cause) { return mapCause(cause); }
        }
        export function rejectsResultPromise(): Promise<Result<string, Failure>> {
          return Promise.reject(new Failure());
        }
      `,
      "apps/example/src/stage1.ts",
    );

    expect(violations.map((violation) => violation.kind)).toEqual([
      "throw",
      "try-statement",
      "promise-reject",
    ]);
    expect(violations.map((violation) => violation.message)).toEqual([
      "Return a typed Result error; throw only in an exactly registered adapter",
      "Use object-form Result.try or Result.tryPromise; production try statements are forbidden",
      "Return Result.err instead of Promise.reject",
    ]);
  });

  it("uses exact adapter identities and permissions from the shared architecture manifest", async () => {
    const code = `
      export function captureExternal() { try { return operation(); } catch (error) { throw error; } }
      export function signalHost() { throw new Error("host"); }
      export function domainFlow() { throw new Error("domain"); }
    `;
    const manifest = manifestWithAdapters([
      adapter("captureExternal", "signal-host"),
      adapter("signalHost", "signal-host"),
    ]);

    expect(
      (await scanFor("lilac/no-exception-flow", code, "apps/example/src/adapter.ts", manifest)).map(
        (violation) => [violation.symbol, violation.kind],
      ),
    ).toEqual([
      ["captureExternal", "try-statement"],
      ["domainFlow", "throw"],
    ]);
  });

  it("allows exact observe-panic throws but never exempts a try statement", async () => {
    const code = `
      export function observePanic() {
        try { return operation(); } catch (cause) {
          if (Panic.is(cause)) throw cause;
          return fallback(cause);
        }
      }
      export function observeRejectedPanic() {
        return Promise.resolve().catch((cause) => {
          if (Panic.is(cause)) throw cause;
          return fallback(cause);
        });
      }
    `;
    const manifest = manifestWithAdapters([
      adapter("observePanic", "observe-panic"),
      adapter("observeRejectedPanic.catch.<callback@1>", "observe-panic"),
    ]);

    expect(
      (await scanFor("lilac/no-exception-flow", code, "apps/example/src/adapter.ts", manifest)).map(
        ({ symbol, kind }) => [symbol, kind],
      ),
    ).toEqual([["observePanic", "try-statement"]]);
  });

  it("does not let observe-panic authorize signaling forms or sibling callables", async () => {
    const code = `
      export function observePanic() { return Promise.reject(error); }
      export function sibling() {
        try { return operation(); } catch (cause) { throw cause; }
      }
      export function signalStream() {
        return new ReadableStream({ start(controller) { controller.error(error); } });
      }
    `;
    const manifest = manifestWithAdapters([
      adapter("observePanic", "observe-panic"),
      adapter("signalStream.start", "observe-panic"),
    ]);

    expect(
      (await scanFor("lilac/no-exception-flow", code, "apps/example/src/adapter.ts", manifest)).map(
        ({ symbol, kind }) => [symbol, kind],
      ),
    ).toEqual([
      ["observePanic", "promise-reject"],
      ["sibling", "try-statement"],
      ["sibling", "throw"],
      ["signalStream.start", "stream-error-signal"],
    ]);
  });

  it("attributes rejection handlers to named and inline callback identities", async () => {
    const code = `
      function namedRejection(cause: unknown) { return cause; }
      function outer() {
        void Promise.resolve().then(undefined, namedRejection);
        void Promise.resolve().catch((cause) => cause);
      }
    `;

    expect(
      (await scanFor("lilac/no-exception-flow", code, "apps/example/src/adapter.ts")).map(
        (violation) => violation.symbol,
      ),
    ).toEqual(["namedRejection", "outer.catch.<callback@1>"]);
    expect(
      await scanFor(
        "lilac/no-exception-flow",
        code,
        "apps/example/src/adapter.ts",
        manifestWithAdapters([
          adapter("namedRejection", "signal-host"),
          adapter("outer.catch.<callback@1>", "signal-host"),
        ]),
      ),
    ).toEqual([]);
    expect(
      (
        await scanFor(
          "lilac/no-exception-flow",
          code,
          "apps/example/src/adapter.ts",
          manifestWithAdapters([adapter("outer", "signal-host")]),
        )
      ).map((violation) => violation.symbol),
    ).toEqual(["namedRejection", "outer.catch.<callback@1>"]);
  });

  it("disambiguates repeated callback identities instead of allowing one registration to own both", async () => {
    const code = `
      function repeated() {
        void Promise.resolve().catch((first) => first);
        void Promise.resolve().catch((second) => second);
      }
    `;
    const identities = (
      await scanFor("lilac/no-exception-flow", code, "apps/example/src/adapter.ts")
    ).map((violation) => violation.symbol);

    expect(identities).toEqual(["repeated.catch.<callback@1>@1", "repeated.catch.<callback@1>@2"]);
    expect(
      (
        await scanFor(
          "lilac/no-exception-flow",
          code,
          "apps/example/src/adapter.ts",
          manifestWithAdapters([adapter("repeated.catch.<callback@1>@1", "signal-host")]),
        )
      ).map((violation) => violation.symbol),
    ).toEqual(["repeated.catch.<callback@1>@2"]);
  });

  it("builds exact class and property-arrow symbol paths", async () => {
    const violations = await scanFor(
      "lilac/no-exception-flow",
      `
        class Runner {
          capture = () => { throw new Error("capture"); };
          handlers = { fail: () => { throw new Error("handler"); } };
        }
        const Controller = class { fail = () => { throw new Error("class expression"); }; };
        const handlers = { fail: () => { throw new Error("object"); } };
        function outer() { values.map(() => { throw new Error("callback"); }); }
      `,
      "apps/example/src/symbols.ts",
    );

    expect(violations.map((violation) => violation.symbol)).toEqual([
      "Runner.capture",
      "Runner.handlers.fail",
      "Controller.fail",
      "handlers.fail",
      "outer.map.<callback@1>",
    ]);
  });

  it("uses exact test/generated exclusions without excluding arbitrary fixture directories", async () => {
    const code = `throw new Error("fixture");`;
    expect(
      await scanFor("lilac/no-exception-flow", code, "apps/example/src/fixtures/production.ts"),
    ).toHaveLength(1);
    expect(await scanFor("lilac/no-exception-flow", code, "apps/example/tests/support.ts")).toEqual(
      [],
    );
    expect(await scanFor("lilac/no-exception-flow", code, "apps/example/test/support.ts")).toEqual(
      [],
    );
    expect(
      await scanFor("lilac/no-exception-flow", code, "apps/example/__tests__/support.ts"),
    ).toEqual([]);
    expect(await scanFor("lilac/no-exception-flow", code, "apps/example/dist/output.js")).toEqual(
      [],
    );
    expect(
      await scanFor("lilac/no-exception-flow", code, "apps/example/generated/output.js"),
    ).toEqual([]);
    expect(
      await scanFor("lilac/no-exception-flow", code, "packages/execution/src/ssh/ssh-exec.ts"),
    ).toHaveLength(1);
  });
});

describe("Stage 5 presentation syntax", () => {
  it("forbids runtime Zod imports in an exact unknown-free module", async () => {
    const source = `
      import { z } from "zod";
      import type { ZodType } from "zod";
      export function render(value: string) { return z.string().parse(value); }
    `;
    expect(
      (
        await scanFor(
          "lilac/no-presentation-decoder-import",
          source,
          "apps/example/src/render.ts",
          manifestWithUnknownFreeModule(),
        )
      ).map((finding) => finding.kind),
    ).toEqual(["presentation-decoder-import"]);
    expect(
      await scanFor(
        "lilac/no-presentation-decoder-import",
        source,
        "apps/example/src/other.ts",
        manifestWithUnknownFreeModule(),
      ),
    ).toEqual([]);
  });

  it.each(['import type { ZodType } from "zod";', 'import {} from "zod";'])(
    "allows %s in an enforced unknown-free module",
    async (source) => {
      expect(
        await scanFor(
          "lilac/no-presentation-decoder-import",
          source,
          "apps/example/src/render.ts",
          manifestWithUnknownFreeModule(),
        ),
      ).toEqual([]);
    },
  );

  it("forbids registered projection and decoder value imports and calls but allows projection types", async () => {
    const findings = await scanFor(
      "lilac/no-presentation-decoder-import",
      `
        import {
          type ToolProjection,
          projectToolObservation as project,
          decodeKnownObservation as decode,
          projectOpenChunk,
        } from "./projection";
        import type { AnotherProjection } from "./projection";
        import * as projection from "./projection";

        declare const value: ToolProjection | AnotherProjection;
        project(value);
        decode(value);
        projectOpenChunk(value);
        projection.projectToolObservation(value);
      `,
      "apps/example/src/render.ts",
      manifestWithPresentationBoundaries(),
    );

    expect(findings).toHaveLength(8);
    expect(findings.map(({ message }) => message)).toEqual([
      expect.stringContaining("projectToolObservation"),
      expect.stringContaining("decodeKnownObservation"),
      expect.stringContaining("projectOpenChunk"),
      expect.stringContaining("value-import"),
      expect.stringContaining("cannot invoke"),
      expect.stringContaining("cannot invoke"),
      expect.stringContaining("cannot invoke"),
      expect.stringContaining("cannot invoke"),
    ]);
  });

  it("tracks tool codec registries through direct, renamed, namespace, and local aliases", async () => {
    const findings = await scanFor(
      "lilac/no-presentation-decoder-import",
      `
        import {
          type ToolProjection,
          toolObservationCodecRegistry,
          knownToolCodecRegistry as knownCodecs,
        } from "./projection";
        import * as projection from "./projection";

        declare const raw: ToolProjection;
        toolObservationCodecRegistry.bash.decode(raw);
        const renamedCodecs = knownCodecs;
        const selectedDecoder = renamedCodecs.bash.decode;
        const indirectDecoder = selectedDecoder;
        indirectDecoder(raw);
        projection.knownToolCodecRegistry.bash.decode(raw);
      `,
      "apps/example/src/render.ts",
      manifestWithPresentationBoundaries(),
    );

    expect(findings).toHaveLength(6);
    expect(findings.filter(({ message }) => message.includes("value-import"))).toHaveLength(3);
    expect(findings.filter(({ message }) => message.includes("cannot invoke"))).toHaveLength(3);
  });

  it("allows type-only ToolProjection imports from a registered boundary module", async () => {
    expect(
      await scanFor(
        "lilac/no-presentation-decoder-import",
        'import type { ToolProjection } from "./projection";',
        "apps/example/src/render.ts",
        manifestWithPresentationBoundaries(),
      ),
    ).toEqual([]);
  });
});

describe("Result callback syntax", () => {
  it("tracks imports, namespaces, aliases, assignments, and typed Result values", async () => {
    const violations = await scanFor(
      "lilac/no-inline-async-result-callback",
      `
        import { Result as R, ok as makeOk } from "better-result";
        import * as Better from "better-result";
        R.map(async (value) => value);
        const banana = R.ok(1);
        const copied = banana;
        copied.andThenAsync(async (value) => R.ok(value));
        const made = makeOk(1);
        made.tapAsync(async (value) => observe(value));
        let assigned;
        assigned = Better.Result.err(error);
        assigned.tryRecoverAsync(async () => makeOk(1));
        Better.Result.tapBothAsync({
          ok: async (value) => observe(value),
          err: async (cause) => observe(cause),
        });
        function typed(typedValue: R<number, Error>) {
          return typedValue.tapErrorAsync(async (cause) => observe(cause));
        }
      `,
      "apps/example/src/result-flow.ts",
    );

    expect(violations).toHaveLength(7);
  });

  it("does not infer Result provenance from variable names or unrelated methods", async () => {
    const violations = await scanFor(
      "lilac/no-inline-async-result-callback",
      `
        import { Result as R } from "better-result";
        values.map(async (value) => value);
        userResult.andThenAsync(async (value) => value);
        pipeline.tapAsync(async (value) => value);
        let later;
        later.map(async (value) => value);
        later = R.ok(1);
      `,
      "apps/example/src/result-flow.ts",
    );

    expect(violations).toEqual([]);
  });
});

describe("Stage 6 persistence and SQLite syntax", () => {
  it("blocks inline JSON and schema decoding only in exact registered store scopes", async () => {
    const source = `
      class Store {
        load(raw: string) {
          const nested = () => JSON.parse(raw);
          const parseJson = JSON.parse;
          const decode = rowSchema.safeParse;
          parseJson(raw);
          decode(raw);
          return rowSchema.safeParse(nested());
        }
        sibling(raw: string) {
          return rowSchema.parse(JSON.parse(raw));
        }
      }
    `;
    const findings = await scanFor(
      "lilac/no-store-inline-decoding",
      source,
      "apps/example/src/store.ts",
      manifestWithStage6(),
    );
    expect(findings.map(({ kind, symbol }) => [kind, symbol])).toEqual([
      ["store-inline-json-decoding", "Store.load.nested"],
      ["store-inline-json-decoding", "Store.load"],
      ["store-inline-schema-decoding", "Store.load"],
      ["store-inline-schema-decoding", "Store.load"],
    ]);
  });

  it("blocks direct transaction APIs and manual control in consumers and descendants", async () => {
    const findings = await scanFor(
      "lilac/no-direct-sqlite-transaction",
      `
        class Store {
          save() {
            const begin = "BEGIN IMMEDIATE";
            this.db.run(begin);
            const child = () => this.db.transaction(() => write()).immediate();
            const rawTransaction = this.db.transaction;
            rawTransaction(() => write());
            child();
            this.db.exec("COMMIT");
          }
          sibling() {
            this.db.transaction(() => write()).immediate();
            this.db.run("ROLLBACK");
          }
        }
      `,
      "apps/example/src/store.ts",
      manifestWithStage6(),
    );
    expect(findings.map(({ kind, symbol }) => [kind, symbol])).toEqual([
      ["manual-sqlite-transaction-control", "Store.save"],
      ["direct-sqlite-transaction", "Store.save.child"],
      ["direct-sqlite-transaction", "Store.save"],
      ["manual-sqlite-transaction-control", "Store.save"],
    ]);
  });
});

describe("JSDoc this parameters", () => {
  it("does not shift the parameters of a Promise executor or a record guard", async () => {
    const executor = await scanFor(
      "lilac/no-exception-flow",
      `new Promise(/** @this {object} */ function (resolve, reject) { reject(error); });`,
      "apps/example/src/service.js",
    );
    expect(executor.map((finding) => finding.kind)).toEqual(["rejection-callback"]);

    const guard = await scanFor(
      "lilac/no-local-is-record",
      `/** @this {object} */
       function isRecord(value) {
         return typeof value === "object" && value !== null && !Array.isArray(value);
       }`,
      "apps/example/src/guard.js",
    );
    expect(guard).toHaveLength(1);
  });
});

describe("JSDoc casts", () => {
  it("does not hide a fixed wait or a Result capture", async () => {
    const waits = await scanFor(
      "lilac/no-fixed-test-wait",
      `
      await Bun.sleep(/** @type {number} */ (100));
      const nap = (ms) => Bun.sleep(/** @type {number} */ (ms));
      await nap(5);
    `,
      "apps/example/tests/example.test.js",
    );
    expect(waits.map((finding) => finding.line)).toEqual([2, 4]);

    const captured = await scanFor(
      "lilac/no-exception-flow",
      `
      import { Result } from "better-result";
      Result.try(/** @type {any} */ ({ try: () => { throw new Error(); }, catch: String }));
    `,
      "apps/example/src/service.js",
    );
    expect(captured).toEqual([]);
  });
});

describe("local record guard syntax", () => {
  it("detects canonical record guards regardless of name except the canonical utility", async () => {
    const code = `
      function asRecord(value: unknown) {
        return typeof value === "object" && value !== null && !Array.isArray(value);
      }
      const objectLike = (candidate: unknown) =>
        !Array.isArray(candidate) && candidate !== null && typeof candidate === "object";
    `;
    expect(
      await scanFor("lilac/no-local-is-record", code, "apps/example/src/guards.ts"),
    ).toHaveLength(2);
    expect(
      await scanFor(
        "lilac/no-local-is-record",
        `export function isRecord(value: unknown) {
          return typeof value === "object" && value !== null && !Array.isArray(value);
        }`,
        "packages/utils/runtime-utils.ts",
      ),
    ).toEqual([]);
  });

  it("detects multi-return guards in functions, class fields, and object properties", async () => {
    const code = `
      function asRecord(value: unknown): Record<string, unknown> | undefined {
        if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
        return value as Record<string, unknown>;
      }
      class GuardSet {
        asRecord = function (candidate: unknown): Record<string, unknown> | undefined {
          if (typeof candidate !== "object" || candidate === null) return undefined;
          if (Array.isArray(candidate)) return undefined;
          return candidate as Record<string, unknown>;
        };
      }
      const guards = {
        objectRecord: (input: unknown): Record<string, unknown> | undefined => {
          if (Array.isArray(input) || input === null || typeof input !== "object") return undefined;
          return input as Record<string, unknown>;
        },
      };
    `;
    expect(
      await scanFor("lilac/no-local-is-record", code, "apps/example/src/multi-return-guards.ts"),
    ).toHaveLength(3);
  });

  it("allows complete decoders, capability checks, and wrappers around canonical isRecord", async () => {
    const code = `
      import { isRecord } from "@stanley2058/lilac-utils";
      function decodeService(value: unknown): value is { id: string } {
        return typeof value === "object" && value !== null && !Array.isArray(value)
          && "id" in value && typeof value.id === "string";
      }
      function hasRunCapability(value: unknown): value is { run(): void } {
        return isRecord(value) && typeof value.run === "function";
      }
      function recordOrUndefined(value: unknown): Record<string, unknown> | undefined {
        return isRecord(value) ? value : undefined;
      }
      function decodeNamed(value: unknown): { id: string } | undefined {
        if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
        if (!("id" in value) || typeof value.id !== "string") return undefined;
        return value as { id: string };
      }
      const capabilities = {
        runnable: (value: unknown): { run(): void } | undefined => {
          if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
          if (!("run" in value) || typeof value.run !== "function") return undefined;
          return value as { run(): void };
        },
      };
    `;
    expect(await scanFor("lilac/no-local-is-record", code, "apps/example/src/decoders.ts")).toEqual(
      [],
    );
  });
});

describe("Oxlint configuration", () => {
  it("limits production-only rules to production files", () => {
    const config = JSON.parse(
      readFileSync(new URL("../../.oxlintrc.json", import.meta.url), "utf8"),
    );
    const productionOverride = config.overrides.find((override: { files?: string[] }) =>
      override.files?.includes("apps/**/*.{js,jsx,cjs,mjs,ts,tsx}"),
    );
    const testOverride = config.overrides.find((override: { files?: string[] }) =>
      override.files?.some((pattern) => pattern.startsWith("**/tests/")),
    );

    expect(config.ignorePatterns).toEqual(
      expect.arrayContaining(["**/dist/**", "**/generated/**", "**/vendor/**"]),
    );
    expect(productionOverride).toMatchObject({
      files: expect.arrayContaining(["packages/**/*.{js,jsx,cjs,mjs,ts,tsx}"]),
      rules: {
        "@typescript-eslint/no-explicit-any": "error",
        "no-nested-ternary": "error",
        "max-depth": ["error", { max: 4 }],
        "max-nested-callbacks": ["error", { max: 4 }],
        "no-lone-blocks": "error",
        "no-dupe-else-if": "error",
      },
    });
    expect(testOverride).toMatchObject({
      rules: {
        "@typescript-eslint/no-explicit-any": "off",
        "no-nested-ternary": "off",
        "max-depth": "off",
        "max-nested-callbacks": "off",
      },
    });
  });
});
describe("test wait policy", () => {
  it("flags fixed Bun.sleep delays, including aliases and zero-duration yields", async () => {
    const violations = await scanFor(
      "lilac/no-fixed-test-wait",
      `
      const runtime = Bun;
      const { sleep: originalWait } = runtime;
      const wait = originalWait;
      const FIXED_DELAY = 2 * 5;
      await Bun.sleep(0);
      await wait(FIXED_DELAY);
      await Bun.sleep(-1);
      await Bun.sleep(variableDelay);
    `,
    );

    expect(violations.map((violation) => violation.kind)).toEqual(["bun-sleep", "bun-sleep"]);
  });

  it("flags a timer name spelled with any escape", async () => {
    const violations = await scanFor(
      "lilac/no-fixed-test-wait",
      String.raw`await Bun["s\leep"](5); await Bun["\x73leep"](5); await Bun["\u0073leep"](5);`,
    );

    expect(violations.map((violation) => violation.kind)).toEqual([
      "bun-sleep",
      "bun-sleep",
      "bun-sleep",
    ]);
  });

  it("flags direct, namespace, require, and chained aliases of node promise timers", async () => {
    const violations = await scanFor(
      "lilac/no-fixed-test-wait",
      `
      import { setTimeout as delay } from "node:timers/promises";
      import * as timers from "timers/promises";
      const { setTimeout: namespacedDelay } = timers;
      const promisedTimers = require("node:timers/promises");
      const pause = delay;
      await pause(1);
      return timers.setTimeout(2);
      await promisedTimers.setTimeout(3);
      await namespacedDelay(4);
    `,
    );

    expect(violations.map((violation) => violation.kind)).toEqual([
      "node-timer-promise",
      "node-timer-promise",
      "node-timer-promise",
      "node-timer-promise",
    ]);
  });

  it("flags awaited Promises resolved by direct and aliased callback timers", async () => {
    const violations = await scanFor(
      "lilac/no-fixed-test-wait",
      `
      import { setTimeout as schedule } from "node:timers";
      const later = setTimeout;
      await new Promise((resolve) => setTimeout(resolve, 0));
      await new Promise((done) => later(() => done("ready"), 5));
      await new Promise((resolve) => schedule(resolve, 10));
      await new Promise((resolve) => globalThis.setTimeout(resolve, 15));
    `,
    );

    expect(violations.map((violation) => violation.kind)).toEqual([
      "promise-timeout",
      "promise-timeout",
      "promise-timeout",
      "promise-timeout",
    ]);
  });

  it("flags fixed calls through one-level local sleep and wait wrappers", async () => {
    const violations = await scanFor(
      "lilac/no-fixed-test-wait",
      `
      import { setTimeout as timerDelay } from "node:timers/promises";
      async function sleep(ms: number): Promise<void> {
        await new Promise<void>((resolve) => setTimeout(resolve, ms));
      }
      const wait = (duration: number) => Bun.sleep(duration);
      function pause(duration: number) {
        return timerDelay(duration);
      }
      const indirect = (duration: number) => sleep(duration);
      const FIXED_DELAY = 2 * 5;
      await sleep(25);
      await wait(FIXED_DELAY);
      await pause(0);
      await sleep(variableDelay);
      await wait(-1);
      await indirect(5);
    `,
    );

    expect(violations.map((violation) => violation.kind)).toEqual([
      "promise-timeout",
      "bun-sleep",
      "node-timer-promise",
    ]);
  });

  it("flags fixed callback timers using split Promise.withResolvers resolvers", async () => {
    const violations = await scanFor(
      "lilac/no-fixed-test-wait",
      `
      const deferred = Promise.withResolvers<void>();
      const { resolve: finish } = deferred;
      const direct = Promise.withResolvers<void>();
      const FIXED_DELAY = 2 * 5;
      setTimeout(finish, 0);
      globalThis.setTimeout(direct.resolve, FIXED_DELAY);
      setTimeout(() => direct.resolve(), 5);
      setTimeout(finish, dynamicDelay);
      setTimeout(direct.resolve, -1);
    `,
    );

    expect(violations.map((violation) => violation.kind)).toEqual([
      "promise-timeout",
      "promise-timeout",
      "promise-timeout",
    ]);
  });

  it("accepts only a nonempty justification immediately before the containing statement", async () => {
    const violations = await scanFor(
      "lilac/no-fixed-test-wait",
      `
      // test-wait-justification: verifies the real debounce deadline fires
      await Bun.sleep(5);
      // test-wait-justification:
      await Bun.sleep(5);
      // test-wait-justification: separated comments do not authorize a wait

      await Bun.sleep(5);
      // test-wait-justification: authorizes the whole statement
      await expect(Bun.sleep(5).then(() => "ready")).resolves.toBe("ready");
    `,
    );

    expect(violations).toHaveLength(2);
    expect(violations.map((violation) => violation.line)).toEqual([5, 8]);
  });

  it("never accepts a justification for zero-duration progression timers", async () => {
    const violations = await scanFor(
      "lilac/no-fixed-test-wait",
      `
      import { setTimeout as delay } from "node:timers/promises";
      // test-wait-justification: a zero timer used to be accepted as an event-loop yield
      await Bun.sleep(0);
      // test-wait-justification: a callback timer is still a zero-duration progression wait
      await new Promise((resolve) => setTimeout(resolve, 0));
      // test-wait-justification: promise timers have the same scheduling race
      await delay(0);
      // test-wait-justification: a longer timer does not excuse the zero timer after it
      await new Promise((resolve) => { setTimeout(resolve, 5); setTimeout(resolve, 0); });
    `,
    );

    expect(violations).toHaveLength(4);
    expect(violations.map((violation) => violation.message)).toEqual([
      expect.stringContaining("cannot be justified"),
      expect.stringContaining("cannot be justified"),
      expect.stringContaining("cannot be justified"),
      expect.stringContaining("cannot be justified"),
    ]);
  });

  it("does not flag rejection guards, abort timers, dynamic waits, or fixture text", async () => {
    const violations = await scanFor(
      "lilac/no-fixed-test-wait",
      `
      await Promise.race([
        operation,
        Bun.sleep(100).then(() => { throw new Error("timeout"); }),
        Bun.sleep(100).then(() => { return Promise.reject(new Error("timeout")); }),
      ]);
      await new Promise((_, reject) => setTimeout(() => reject(new Error("timeout")), 100));
      await new Promise((resolve) => setTimeout(() => controller.abort(), 100));
      await new Promise((resolve) => setTimeout(resolve, duration));
      const fixture = "await Bun.sleep(100); setTimeout(resolve, 5)";
    `,
    );

    expect(violations).toEqual([]);
  });

  it("reports source locations and actionable diagnostics", async () => {
    const [violation] = await scanFor(
      "lilac/no-fixed-test-wait",
      "\nawait Bun.sleep(0);",
      "apps/example/sample.test.ts",
    );

    expect(violation).toMatchObject({
      file: "apps/example/sample.test.ts",
      line: 2,
      column: 7,
      kind: "bun-sleep",
      message: expect.stringContaining("fixed Bun.sleep progression delay"),
    });
  });
});
