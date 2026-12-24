import type { CompatibilitySink } from "./manifest.ts";

export interface LocatedModule {
  readonly workspace: string;
  readonly packageName: string;
  /** Relative to the workspace. */
  readonly module: string;
}

/** `module` starts at the repository root, unless `package` names the workspace it is relative to. */
interface ModuleReference {
  readonly module: string;
  readonly package?: string;
}

/** The module that decides which workspace a registration belongs to. */
type RoutedRegistration = ModuleReference | { readonly identity: ModuleReference };

export interface RegistrationRouter {
  /** Fails when no active workspace holds the module. */
  readonly locate: (repositoryPath: string) => LocatedModule;
  /** The registrations of the workspace, with modules relative to it. */
  readonly route: <T extends RoutedRegistration>(
    root: string,
    registrations: readonly T[],
  ) => readonly T[];
  /** Another workspace recognizes the same sink by its package. */
  readonly routeSinks: <T extends { readonly sink: CompatibilitySink }>(
    root: string,
    registrations: readonly T[],
  ) => readonly T[];
}

/** References that the analyzer also resolves in another workspace, by its package. */
const CROSS_WORKSPACE_REFERENCES = new Set(["adapter", "canonicalTools", "codecs"]);

function isModuleReference(value: unknown): value is ModuleReference {
  return (
    typeof value === "object" &&
    value !== null &&
    "module" in value &&
    typeof value.module === "string"
  );
}

function ownerOf(registration: RoutedRegistration): ModuleReference {
  return "identity" in registration ? registration.identity : registration;
}

export function createRegistrationRouter(
  workspaces: readonly (readonly [root: string, packageName: string])[],
): RegistrationRouter {
  function locate(repositoryPath: string): LocatedModule {
    const workspace = workspaces.find(([root]) => repositoryPath.startsWith(`${root}/`));
    if (!workspace) {
      throw new Error(
        `Architecture registration module ${repositoryPath} is in no active workspace. Start it with a root from ACTIVE_WORKSPACES.`,
      );
    }
    const [root, packageName] = workspace;
    return { workspace: root, packageName, module: repositoryPath.slice(root.length + 1) };
  }

  function relativeReference<T extends ModuleReference>(
    reference: T,
    field: string,
    owner: ModuleReference,
  ): T {
    if (reference.package !== undefined) return reference;
    const from = locate(owner.module);
    const { workspace, packageName, module } = locate(reference.module);
    if (workspace === from.workspace) return { ...reference, module };
    if (CROSS_WORKSPACE_REFERENCES.has(field)) {
      return { package: packageName, ...reference, module };
    }
    throw new Error(
      `Architecture registration of ${owner.module} has its ${field} in another workspace: ${reference.module}. The analyzer resolves ${field} only in the workspace of the registration. Keep both modules in one workspace.`,
    );
  }

  function relativeRegistration<T extends RoutedRegistration>(
    registration: T,
    owner: ModuleReference,
  ): T {
    if (isModuleReference(registration)) return relativeReference(registration, "module", owner);
    const relative = (value: unknown, field: string): unknown =>
      isModuleReference(value) ? relativeReference(value, field, owner) : value;
    const fields = Object.entries(registration).map(([field, value]) => [
      field,
      Array.isArray(value) ? value.map((item) => relative(item, field)) : relative(value, field),
    ]);
    return Object.fromEntries(fields);
  }

  function route<T extends RoutedRegistration>(
    root: string,
    registrations: readonly T[],
  ): readonly T[] {
    return registrations.flatMap((registration) => {
      const owner = ownerOf(registration);
      if (locate(owner.module).workspace !== root) return [];
      return [relativeRegistration(registration, owner)];
    });
  }

  function routeSink(root: string, sink: CompatibilitySink): CompatibilitySink | undefined {
    if (sink.kind === "external") return sink;
    const { exportName } = sink;
    const { workspace, packageName, module } = locate(sink.module);
    if (workspace === root) return { kind: "local", module, exportName };
    // The analyzer matches an external sink by its declared name, which a nested callable shares.
    if (exportName.includes(".")) return undefined;
    return { kind: "external", package: packageName, exportName };
  }

  function routeSinks<T extends { readonly sink: CompatibilitySink }>(
    root: string,
    registrations: readonly T[],
  ): readonly T[] {
    return registrations.flatMap((registration) => {
      const sink = routeSink(root, registration.sink);
      return sink ? [{ ...registration, sink }] : [];
    });
  }

  return { locate, route, routeSinks };
}
