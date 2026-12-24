import { cpSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { beforeAll, describe, expect, test } from "bun:test";

import { buildAnalyzer } from "./build.ts";
import {
  type ArchitectureManifest,
  type CompatibilityOutput,
  type CompatibilitySink,
  type PersistedCodecRegistration,
  type PersistedStoreConsumerRegistration,
  ruleZonesOf,
  type WorkspaceArchitecture,
} from "./manifest.ts";
import { createRegistrationRouter } from "./registration-routing.ts";
import { checkArchitecture } from "./runner.ts";
import { findWorkspaceCycle, validateWorkspaceInventory } from "./workspace-inventory.ts";

const REPOSITORY_ROOT = path.resolve(import.meta.dir, "../..");
const WORKSPACES = [
  ["packages/store", "@fixture/store"],
  ["packages/store-codec", "@fixture/store-codec"],
] as const;
const router = createRegistrationRouter(WORKSPACES);

const NO_REGISTRATIONS = {
  boundaryDecoders: [],
  opaqueUnknown: [],
  capabilityPredicates: [],
  exceptionAdapters: [],
  openProtocolAdapters: [],
  panicSites: [],
  compatibilityOutputs: [],
  structuredLoggers: [],
  taggedErrorFormatters: [],
  eventCodecRegistries: [],
  toolCodecRegistries: [],
  resultDecoders: [],
  unknownFreeModules: [],
  sqliteTransactionAdapters: [],
  sqliteTransactionConsumers: [],
  rawEventMessageBoundaries: [],
  eventDeliveryApis: [],
  eventDeliveryConsumers: [],
} as const;

function codecAt(module: string, fixtureModule = module): PersistedCodecRegistration {
  return {
    identity: { module, exportName: "decodeStoredName" },
    inputParameter: 0,
    fixtureCatalog: { module: fixtureModule, exportName: "storedNameCodecCases" },
    provenance: ["current"],
    legacyOutcome: "rejected",
  };
}

function consumerOf(codec: PersistedCodecRegistration): PersistedStoreConsumerRegistration {
  return {
    identity: { module: "packages/store/src/store.ts", exportName: "readStoredName" },
    codecs: [codec.identity],
  };
}

function manifestWith(
  codec: PersistedCodecRegistration,
  consumers: readonly PersistedStoreConsumerRegistration[],
  sinksOf: (
    root: string,
  ) => Partial<
    Pick<WorkspaceArchitecture, "structuredLoggers" | "taggedErrorFormatters">
  > = () => ({}),
): ArchitectureManifest {
  return {
    version: 1,
    workspaces: WORKSPACES.map(([root, packageName]) => {
      const registrations = {
        ...NO_REGISTRATIONS,
        ...sinksOf(root),
        name: root,
        root,
        packageName,
        tsconfig: `${root}/tsconfig.json`,
        persistedCodecs: router.route(root, [codec]),
        persistedStoreConsumers: router.route(root, consumers),
        operationalResultApis: router.route(root, [
          codec.identity,
          ...consumers.map(({ identity }) => identity),
        ]),
      };
      return { ...registrations, ruleZones: ruleZonesOf(registrations) };
    }),
  };
}

const CODEC_SOURCE = `
import { Result, TaggedError } from "better-result";

export class StoredNameError extends TaggedError("StoredNameError")<{ readonly message: string }> {}

export function decodeStoredName(
  raw: string,
): Result<{ readonly value: string; readonly provenance: "current" }, StoredNameError> {
  if (!raw.startsWith("name:")) return Result.err(new StoredNameError({ message: "Not a name." }));
  return Result.ok({ value: raw.slice(5), provenance: "current" });
}

export const storedNameCodecCases = {
  current: { input: "name:a", outcome: "ok", provenance: "current" },
  legacy: { input: "a", outcome: "error" },
  "missing-defaulted": { input: "", outcome: "error" },
  "unsupported-version": { input: "name2:a", outcome: "error" },
  "malformed-serialization": { input: "{", outcome: "error" },
  "corrupt-fields": { input: "nam", outcome: "error" },
} as const;
`;

function storeSource(codecImport: string): string {
  return `
import type { Result } from "better-result";
import { decodeStoredName, type StoredNameError } from "${codecImport}";

export function readStoredName(raw: string): Result<string, StoredNameError> {
  return decodeStoredName(raw).map(({ value }) => value);
}
`;
}

async function withRepository(
  files: Readonly<Record<string, string>>,
  run: (repositoryRoot: string) => Promise<void>,
): Promise<void> {
  const repositoryRoot = mkdtempSync(path.join(tmpdir(), "lilac-relocation-"));
  try {
    for (const [file, content] of Object.entries(files)) {
      mkdirSync(path.dirname(path.join(repositoryRoot, file)), { recursive: true });
      writeFileSync(path.join(repositoryRoot, file), content);
    }
    await run(repositoryRoot);
  } finally {
    rmSync(repositoryRoot, { recursive: true, force: true });
  }
}

async function check(
  sources: Readonly<Record<string, string>>,
  manifest: ArchitectureManifest,
): Promise<readonly string[]> {
  const tsconfig = JSON.stringify({
    compilerOptions: {
      strict: true,
      target: "ESNext",
      module: "Preserve",
      moduleResolution: "bundler",
      noEmit: true,
      lib: ["ESNext"],
      types: [],
    },
    include: ["**/*.ts"],
  });
  const files = {
    ...sources,
    ...Object.fromEntries(
      WORKSPACES.flatMap(([root, name]) => [
        [`${root}/tsconfig.json`, tsconfig],
        [`${root}/package.json`, JSON.stringify({ name })],
        [`${root}/index.ts`, "export {};\n"],
      ]),
    ),
  };
  const lines: string[] = [];
  await withRepository(files, async (repositoryRoot) => {
    const modules = path.join(repositoryRoot, "node_modules");
    mkdirSync(path.join(modules, "@fixture"), { recursive: true });
    symlinkSync("../../packages/store-codec", path.join(modules, "@fixture/store-codec"), "dir");
    cpSync(
      path.join(REPOSITORY_ROOT, "apps/core/node_modules/better-result"),
      path.join(modules, "better-result"),
      { recursive: true, dereference: true },
    );
    await checkArchitecture(repositoryRoot, manifest, (line) => lines.push(line));
  });
  return lines;
}

/** Judges the store with its codec at the given path and everything else unchanged. */
async function judge(
  codecModule: string,
  codecImport: string,
  consumersOf: (
    codec: PersistedCodecRegistration,
  ) => readonly PersistedStoreConsumerRegistration[] = (codec) => [consumerOf(codec)],
): Promise<readonly string[]> {
  const codec = codecAt(codecModule);
  return check(
    { [codecModule]: CODEC_SOURCE, "packages/store/src/store.ts": storeSource(codecImport) },
    manifestWith(codec, consumersOf(codec)),
  );
}

function sinkAt(module: string, exportName: string): { readonly sink: CompatibilitySink } {
  return { sink: { kind: "local", module, exportName } };
}

const FORMATTER_SOURCE = `
import type { StoredNameError } from "./codec";

export function formatError(error: StoredNameError): string {
  return error._tag;
}
`;

const LOGGING_SOURCE = `
import type { StoredNameError } from "@fixture/store-codec/src/codec";
import { formatError } from "@fixture/store-codec/src/format";
import { formatError as formatOther } from "@fixture/store-codec/src/other-format";

export function log(fields: Readonly<Record<string, unknown>>): void {
  void fields;
}

export function logFormatted(error: StoredNameError): void {
  log({ error: formatError(error) });
}

export function logOther(error: StoredNameError): void {
  log({ error: formatOther(error) });
}
`;

describe.concurrent("path-routed registrations", () => {
  beforeAll(buildAnalyzer, 600_000);

  test("moves a codec to another workspace by its path alone", async () => {
    expect(await judge("packages/store/src/codec.ts", "./codec")).toEqual([]);
    expect(
      await judge("packages/store-codec/src/codec.ts", "@fixture/store-codec/src/codec"),
    ).toEqual([]);
  });

  test("still judges a moved codec and its callers", async () => {
    await expect(
      judge("packages/store-codec/src/codec.ts", "@fixture/store-codec/src/codec", () => []),
    ).rejects.toThrow(
      "Unregistered persisted store consumer in packages/store: src/store.ts#readStoredName calls @fixture/store-codec#src/codec.ts#decodeStoredName.",
    );
  });

  test("names the package of a reference that crosses workspaces", () => {
    const codecModule = "packages/store-codec/src/codec.ts";
    const consumer = consumerOf(codecAt(codecModule));

    expect(router.route("packages/store", [consumer])).toEqual([
      {
        identity: { module: "src/store.ts", exportName: "readStoredName" },
        codecs: [
          {
            package: "@fixture/store-codec",
            module: "src/codec.ts",
            exportName: "decodeStoredName",
          },
        ],
      },
    ]);
    expect(router.route("packages/store-codec", [consumer])).toEqual([]);
    const local = { module: "packages/store/src/codec.ts", exportName: "decodeStoredName" };
    expect(router.route("packages/store", [{ ...consumer, codecs: [local] }])[0]?.codecs).toEqual([
      { module: "src/codec.ts", exportName: "decodeStoredName" },
    ]);
    const named = { package: "@fixture/store-codec", module: "src/codec.ts", exportName: "decode" };
    expect(router.route("packages/store", [{ ...consumer, codecs: [named] }])[0]?.codecs).toEqual([
      named,
    ]);
  });

  test("rejects references and modules that the analyzer could not resolve", () => {
    const split = codecAt("packages/store-codec/src/codec.ts", "packages/store/src/codec-cases.ts");
    expect(() => router.route("packages/store-codec", [split])).toThrow(
      "has its fixtureCatalog in another workspace: packages/store/src/codec-cases.ts",
    );
    for (const module of ["src/codec.ts", "packages/removed/src/codec.ts"]) {
      expect(() => router.route("packages/store", [{ module, exportName: "decode" }])).toThrow(
        `Architecture registration module ${module} is in no active workspace`,
      );
    }
  });

  test("does not trust a formatter of the same package and name in another module", async () => {
    const codec = codecAt("packages/store-codec/src/codec.ts");
    const manifest = manifestWith(codec, [], (root) => ({
      structuredLoggers: router.routeSinks(root, [
        { ...sinkAt("packages/store/src/store.ts", "log"), reason: "Fixture logger." },
      ]),
      taggedErrorFormatters: router
        .routeSinks(root, [sinkAt("packages/store-codec/src/format.ts", "formatError")])
        .map(({ sink }) => sink),
    }));
    const lines = await check(
      {
        "packages/store-codec/src/codec.ts": CODEC_SOURCE,
        "packages/store-codec/src/format.ts": FORMATTER_SOURCE,
        "packages/store-codec/src/other-format.ts": FORMATTER_SOURCE,
        "packages/store/src/store.ts": LOGGING_SOURCE,
      },
      manifest,
    );
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("identity=src%2Fstore.ts%23logOther%5B");
  });

  test("recognizes a sink from another workspace by its package and module", () => {
    const output = (exportName: string): CompatibilityOutput => ({
      ...sinkAt("packages/store-codec/src/wire.ts", exportName),
      category: "http",
      reason: "Fixture wire contract.",
    });
    const sinksOf = (root: string) =>
      router
        .routeSinks(root, [output("sendReply"), output("createServer.<callback@1>")])
        .map(({ sink }) => sink);

    expect(sinksOf("packages/store")).toEqual([
      {
        kind: "workspace",
        packageName: "@fixture/store-codec",
        identity: { module: "src/wire.ts", exportName: "sendReply" },
      },
      {
        kind: "workspace",
        packageName: "@fixture/store-codec",
        identity: { module: "src/wire.ts", exportName: "createServer.<callback@1>" },
      },
    ]);
    expect(sinksOf("packages/store-codec")).toEqual([
      { kind: "local", module: "src/wire.ts", exportName: "sendReply" },
      { kind: "local", module: "src/wire.ts", exportName: "createServer.<callback@1>" },
    ]);
  });
});

describe("workspace dependency cycles", () => {
  test("names the cycle without the workspaces that only lead to it", () => {
    const workspace = (name: string, ...dependencies: string[]) => ({ name, dependencies });

    expect(
      findWorkspaceCycle([
        workspace("app", "a", "zod"),
        workspace("a", "b"),
        workspace("b", "c"),
        workspace("c", "a"),
      ]),
    ).toEqual(["a", "b", "c", "a"]);
    expect(
      findWorkspaceCycle([workspace("app", "a", "b"), workspace("a", "b"), workspace("b")]),
    ).toBeUndefined();
  });

  test.each(["devDependencies", "peerDependencies", "optionalDependencies"])(
    "rejects a cycle that %s closes",
    async (field) => {
      const files = {
        "packages/store/package.json": JSON.stringify({
          name: "@fixture/store",
          dependencies: { "@fixture/store-codec": "workspace:*" },
        }),
        "packages/store-codec/package.json": JSON.stringify({
          name: "@fixture/store-codec",
          [field]: { "@fixture/store": "workspace:*" },
        }),
        "apps/README.md": "",
      };
      const codec = codecAt("packages/store/src/codec.ts");
      await withRepository(files, async (repositoryRoot) => {
        await expect(
          validateWorkspaceInventory(repositoryRoot, manifestWith(codec, [])),
        ).rejects.toThrow(
          "Workspace dependency cycle: @fixture/store -> @fixture/store-codec -> @fixture/store.",
        );
      });
    },
  );
});
