# Architecture Gate

The permanent architecture gate combines type-aware analysis with focused production-syntax
checks. It analyzes one TypeScript `Program` per active Bun workspace and reports every finding as an error
with an exact source location, rule, owning symbol, and remediation. Type-aware findings also carry a
fingerprint.

```sh
# Standalone subsets for focused development
bun scripts/architecture/runner.ts check
bun test ./scripts/architecture/*.test.ts

# Full permanent gate, concurrent local check, then conservative repository CI
bun run lint
bun run check
bun run ci
```

The standalone commands cover only their named subset. Use `bun run lint` for the complete lint and
architecture gate. `bun run check` overlaps independent generated-code, lint, test, typecheck, and format
gates for local validation; `bun run ci` runs the same classes of checks conservatively in series.

There is no baseline, suppression, inventory-expansion, or migration-status path. `runner.ts` accepts only
`check`; new findings must be fixed or represented by one of the exact reviewed registrations below.

## Fail-Closed Inventory

`workspace-inventory.ts` discovers every `apps/*` and `packages/*` directory containing `package.json`.
The gate fails before analysis when a discovered workspace is missing from `ACTIVE_WORKSPACES`, a manifest
workspace no longer exists, or a root is duplicated. Adding a workspace therefore requires adding its
architecture policy in the same change.

The same step rejects a cycle between workspaces through any dependency field of `package.json` and
names it.

Every active workspace always receives every rule in `FINAL_PACKAGE_WIDE_ARCHITECTURE_RULES` over the
single `**` zone. Registration-owned rules remain exact: `ruleZonesOf` derives their zones from the
registrations, and manifest integrity rejects missing, stale, wildcard, or extra zones.

## Exact Registrations

`manifest.ts`, `boundary-decoders.ts`, `precise-exception-identities.ts`, and
`reviewed-exception-adapters.ts` are the reviewed catalog for:

- boundary decoders, opaque values, and exact capability predicates;
- open-protocol adapters and their explicit local fallback variants;
- event, tool, Result-decoder, persistence, and SQLite contracts;
- event delivery APIs and cross-workspace consumers;
- operational Result APIs, compatibility outputs, and Panic sites; and
- host-signal adapters and defect supervisors.

Registrations name exact modules and symbols, and a registration whose symbol is gone fails its workspace.
TaggedError formatters and structured loggers are not resolved, so remove their entries with their symbols.
Specialized Result-bearing registrations must also appear
in `operationalResultApis`. Event codec registrations point to one strict `defineLilacEvents` catalog;
the analyzer derives canonical and family membership and verifies that the codec registry is projected
from that exact catalog.

`APPROVED_EXCEPTION_ADAPTER_CATALOG` is derived only from exact host-signal and Panic-observation
registrations. External-to-Result capture is intrinsic and is not an exception-adapter category or
inventoried registration. Manifest integrity validates callable identity,
direction, syntax kinds, provenance, external/host relationship, reason, complete registration coverage,
and `APPROVED_EXCEPTION_ADAPTER_CATALOG_SHA256`. Change the owning registration, review the derived
catalog metadata, then update the digest and focused tests.

### Path-routed registrations

Boundary decoders and registrations of code that started in Core name their module from the repository root,
such as `packages/execution/src/jobs/job-store.ts`. `registration-routing.ts` gives each workspace the registrations
below its root and removes the prefix. To move a file, replace its path in the registrations, and add a new
workspace to `ACTIVE_WORKSPACES`. A path outside every active workspace fails. Moving an exception adapter also
changes the catalog digest. The other registrations name modules relative to their workspace.

References inside a registration follow the file they name:

- `codecs`, `adapter`, and `canonicalTools` may point to another workspace. The router then adds the `package`
  that the analyzer resolves them by.
- Every other reference, such as `fixtureCatalog` or `rollbackSentinel`, must stay in the workspace of the
  registration. The router fails and names both modules.
- A sink, such as a TaggedError formatter, is `local` in its own workspace. Every other workspace gets it as
  `workspace`, which the analyzer matches by package, module and name.
- An exception adapter may signal its host through an adapter of another workspace.

A `panicSites` fingerprint contains its workspace and module, so a moved site needs a new fingerprint.

## Permanent Rules

`architecture/no-deprecated` promotes TypeScript's deprecated-reference suggestions to errors in every
production workspace. It includes dependency declarations, follows aliases, and checks the selected
overload. Diagnostics include the declaration's deprecation guidance when present. It uses the compiler's
suggestion diagnostics. TypeScript 7.1
also reports a deprecated property where an object literal supplies it. The rule ignores that case and
covers only references to deprecated declarations.
The existing source exclusions apply; this is not a scan of dependency implementations or test files.

Semantic rules enforce boundary decoding, domain-owned `unknown`, assertion and predicate safety, closed
union exhaustiveness, declarative Result handling, Panic registration, compatibility serialization,
redacted TaggedError logging, event delivery, persisted codecs, and SQLite transaction atomicity.
Production code must compose actual `better-result` values through `match`, `map`, `mapError`, `andThen`,
`tryRecover`, `gen`, or collection helpers instead of reading branch discriminants, invoking branch guards,
or extracting with `unwrap`. The analyzer resolves aliases and the installed library declarations so domain
objects and serialized compatibility envelopes with their own `status` fields remain unaffected.
Actual Result `match` calls also may not rebuild both `{ status: "ok", value }` and
`{ status: "error", error }` branches; domain projections and `Result.codec` envelopes remain valid.

One local settlement form is intrinsic: a positive instance `result.isErr()` may be the complete condition
of an `if` when `result` is a `const` local declared earlier in the same lexical block, or a parameter that
is never reassigned and the `if` sits directly in that function's body. The initializer can be any
expression. The Err branch may return, throw, or record failure state before continuing; after a terminal
Err branch, read `result.value`. Negated or compound conditions, ternaries, `isOk`, static guards, and all
other manual Result discrimination remain invalid.

`architecture/no-repeated-result-match` rejects a second `match` on the same Result binding, the
match-the-error-then-match-the-value shape that needs a placeholder in the impossible arm.
`architecture/no-nested-result-continuation` rejects a `match` whose arms both return continuation
functions when it sits inside another such match's arms. Settle each Result once with `Result.gen` or the
`isErr()` guard above and continue at the function's base indentation.

Object-form `Result.try` and `Result.tryPromise` are intrinsic capture boundaries only through direct
immutable `better-result` import bindings and need no exception registration. Catch mappers must be inline
or direct immutable function bindings with visible implementations, and must return captured data rather
than throw, reject, or signal a host;
exported and operational Result error contracts cannot contain `Panic` or `unknown`. Function-form capture
remains invalid because it exposes `UnhandledException`.

The syntax rules (`lilac/*`) reject every production `TryStatement`, which no registration can exempt, as well as
unregistered host exception flow, inline async Result callbacks, presentation decoder imports,
store-owned inline decoding, direct SQLite transactions, `else` branches after terminal statements,
ordered disjunctive `if`/`else if` chains that should use `switch (true)`, redundant branches (a chain arm
that repeats an earlier arm's body, or an `if` that repeats the previous `if`'s condition when the first
body writes nothing the condition reads), record guards declared outside their canonical modules, and
violations of the unified managed-blob seam. `lilac/no-fixed-test-wait` rejects fixed waits in test files.
Oxlint also applies the permanent package-wide nested-ternary, `max-depth` (4), `max-nested-callbacks` (4;
immediately invoked functions count), `no-lone-blocks`, and `no-dupe-else-if` rules to production code.
Syntax registrations use the same exact manifest identities as semantic analysis; there is no
separate syntax exception catalog.

`no-unused-private-class-members` is off because Oxlint does not follow `this` into a bound
`Result.gen(async function* (this: Owner) { ... }, this)` callback and reports members used only there.
Turn it on once Oxlint resolves an explicit `this` parameter.

Every workspace registers the structured loggers. `UNREDACTED_LOG_MODULES` lists the modules that still log a
TaggedError without its formatter. Fix those modules and do not add others.

### Unified blob storage

`BLOB_STORAGE_ARCHITECTURE_POLICY` registers the storage workspace, adapter construction owners, Core
close owner, materialization modules, current event schema, and benchmark target modules. The syntax
rules enforce these contracts:

- only `packages/blob-storage` imports Bun S3 storage operations;
- `packages/blob-storage` does not import another Lilac workspace domain;
- only registered composition and benchmark modules construct adapters;
- current event schemas and the persistence of every workspace do not store managed inline bytes, except in
  `inlineBlobExemptWorkspaces`, which is empty;
- only the Core runtime owner closes the runtime-composed `BlobStore`; the benchmark closes its
  separate store;
- `BlobStore.open` stays in registered hydration or materialization modules; and
- legacy blob decoder imports are forbidden.

The BLOB-column check has one registered structured-data exception, by module and column: conversation-thread
vector embeddings. Legacy migration tools were removed after `f2c90667`. Older deployments must follow the cutoff
in `MIGRATIONS.md` before upgrading.

Semantic and syntax checks share the exclusions in `source-policy.ts`. Test modules, test-support
trees, vendored source, generated output, and the Core remote-runner bundle are excluded. Generated
bundles are checked at their TypeScript source. A `fixtures` directory alone is not an exclusion:
production `src/fixtures` is checked, while fixtures under test-support trees are excluded.

### Persisted Codecs

Each `persistedCodecs` registration names one exact Result-returning callable, its persisted input
parameter, one exact fixture catalog, and its complete success-provenance union. Success has the shape
`{ value: Decoded; provenance }`; `current` is required. A normal compatibility codec also requires
`migrated`. A clean-break codec declares `legacyOutcome: "rejected"`, omits `migrated`, and must reject
its legacy fixture. `missing-defaulted` is allowed only for a genuine missing-value default contract.
Decoded values and owned errors recursively exclude `any`, `unknown`, and `never`.

The fixture catalog contains exactly `current`, `legacy`, `missing-defaulted`, `unsupported-version`,
`malformed-serialization`, and `corrupt-fields`. The current fixture succeeds with current provenance.
The legacy fixture either succeeds with migrated provenance or fails under a registered clean break.
The missing fixture succeeds with `missing-defaulted` only when registered; otherwise it fails.
Unsupported, malformed, and corrupt fixtures fail without provenance.

Every codec is also an `operationalResultApis` entry. `persistedStoreConsumers` binds store policy to
the complete codec set each consumer must call, and each consumer is likewise an operational Result API.
`lilac/no-store-inline-decoding` rejects `JSON.parse`, Zod-style `parse` or `safeParse`, and their async
variants in registered consumers and nested callbacks. Persisted decoding belongs in the registered
codec, not in the store.

### SQLite Results

Each `sqliteTransactionAdapters` registration names the adapter, database and operation parameters,
rollback sentinel, Panic classifier, and SQLite driver classifier. The adapter must:

- accept a real `bun:sqlite` `Database` and a callback returning a direct Result;
- invoke `Database.transaction` with a callback that returns a plain value;
- throw one exact non-exported sentinel when the logical callback returns Err and recover only that
  sentinel from an object-form `Result.try` captured outcome outside the driver callback;
- take a positive branch controlled only by exact `better-result#Panic.is` classification of the captured
  cause and rethrow that same cause before ordinary driver classification;
- return only failures recognized by the exact registered SQLite driver classifier;
- rethrow every unrecognized thrown value as a defect; and
- be linked in `operationalResultApis`.

The direct Err discriminator required inside that exact driver callback is the only registered exception
to declarative Result handling. The analyzer derives it from the SQLite adapter registration and verifies
that the branch throws the registered private rollback sentinel; registration does not exempt other Result
branching in the adapter.

`architecture/no-result-err-in-sqlite-callback` resolves the actual `bun:sqlite` callback and
`better-result` declarations. It rejects inline `Result.err` and named callbacks whose return type
contains `Err`, preventing a logical failure from being committed as a plain callback return.

Each `sqliteTransactionConsumers` entry must invoke its exact adapter and be linked in
`operationalResultApis`. `lilac/no-direct-sqlite-transaction` rejects direct `.transaction()` calls and
SQL `BEGIN`, `COMMIT`, or `ROLLBACK` in registered consumers and descendants. The registered adapter is
the only rollback exception boundary.

For either contract, land focused real compatibility or atomicity tests before registration, register
every public or operational Result consumer, and add every owned module to the exact semantic zone.
Manifest integrity rejects broad, missing, extra, and stale zones. Run `bun run test:architecture`,
`bun run typecheck:architecture`, the architecture runner, `bun run lint`, and `bun run fmt:check` after
changing these registrations.

The real-library fixtures use installed `better-result` 3.0 and `bun:sqlite` to exercise all six
persistence outcomes plus commit, logical-Err rollback, recognized driver failure mapping, and exact
Panic identity propagation against in-memory SQLite.

## Implementation

The policy is TypeScript and the analysis is Rust. `runner.ts check` validates the workspace inventory and
manifest integrity, builds the crate in `native/`, sends it the manifest as one JSON request, and prints the
findings in manifest order. `native.ts` owns that request, and `native/src/model.rs` is its other side.

The crate links the `tsrs` compiler crates, so a type question is a function call. It needs `cargo` on
`PATH`; `native/rust-toolchain.toml` pins the toolchain. The first build in a checkout takes about a minute.
Cargo runs again only when a digest of the crate's sources or the binary itself has changed.

The compiler crates expose internals without a stability promise. `native/Cargo.toml` pins them to the exact
`tsrs` version in the root `package.json`, and a test compares the two. Upgrade them together, then expect
to repair compile errors in `ts.rs` and `cx.rs` first.

Every workspace runs on its own thread in one process, with one `Program` each. Programs share parsed files.
Each program judges its production files with one checker per 512 KB of source, in three passes
(`driver.rs`):

1. The survey rejects unresolved imports of rule-critical packages and collects the Result calls that let a
   function accept `unknown`.
2. The second pass decides which error classifiers receive only captured failures.
3. The last pass checks each registration with the file that it names (`registrations.rs`), then applies the
   rules to each file.

A checker sees the whole `Program` but judges only its own files, and types belong to one checker. A rule that
collects facts across files must therefore collect them in the survey, as nodes or plain data. Findings must
not depend on the number of checkers; tests compare several counts.

TypeScript 7 adds types and casts from JSDoc to the syntax tree of a JavaScript file. Rules judge the written
code, so they read a declared type with `written_type` and walk a file with `each_written_node`.

The syntax rules (`native/src/syntax/`) need no types. They parse every source file of the workspaces in
parallel with the analysis and free each tree before the next file. The request names the files that count as
production and test code, so `source-policy.ts` stays the one definition.

The crate also builds `provider-option-schema`, which resolves the AI SDK option types for
`scripts/generate-provider-option-schema.ts`.

Cross-workspace rules read the package-root, event-delivery, persistence, and approved-exception catalogs that
`runner.ts` derives from the whole manifest. A workspace that cannot be judged fails the command after the
findings of the other workspaces are printed.

`native/target/findings.json` keeps the findings of the last run (`cache.rs`). A workspace is judged again when
its part of the request, the analyzer, or any path that its program looked at has changed. Those paths include
missing files that would change a module resolution. `disk.rs` records them, so the analyzer must read files only
through the compiler host. Workspaces that cannot be judged are not kept. Delete the file to force a full run; CI
starts without one.

Measure changes without the cache file, on the same checkout before and after. The runner does not wait for the
analyzer to exit, so `time` on the runner misses its CPU time and memory. In a compound condition, put syntax
checks before checker calls.

### Verify an analyzer change

A clean repository has no findings, so a broken rule also passes. After you change the crate or upgrade `tsrs`,
compare the findings before and after in two more runs: one with the registrations removed, and one with every rule
applied to `**`. The repository has almost no JavaScript, so test JavaScript input separately.

Commit `76b5a102` holds the last TypeScript analyzer, which can serve as a reference. For JavaScript files, use
`63679e68`, which ran on TypeScript 6 and does not put JSDoc types in the syntax tree. Commit `2c8566ae` holds
the last TypeScript version of the syntax rules, in `scripts/oxlint-plugins`.

Copies of the crate that share a cargo target directory can return the old binary. Run
`cargo clean -p lilac-architecture` and compare binary hashes before you trust a result.

Link-time optimization, one codegen unit, `target-cpu=native`, huge pages, shared path lookups, and more checkers did
not make the analyzer faster. Profile-guided optimization saved about 13%, but it needs a 12 MB profile in Git or a
second build. An incremental analyzer needs a resident process of about 1.2 GB, which the user must approve.
