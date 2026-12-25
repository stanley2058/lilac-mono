import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { NativeClient, type CacheScope } from "@stanley2058/lilac-client";
import { WorkspaceProvider } from "../../src/workspace-context";

const scope: CacheScope = {
  installationId: "fixture",
  principalId: "owner",
  protocolVersion: 1,
  projectionVersion: 1,
};

export function renderInWorkspace(children: ReactNode): string {
  const client = new NativeClient({
    scope,
    openSocket: () => {
      throw new Error("No socket needed for a static render");
    },
    bootstrap: async () => {
      throw new Error("No bootstrap needed for a static render");
    },
  });
  return renderToStaticMarkup(
    <WorkspaceProvider
      client={client}
      scope={scope}
      initial={{
        installationId: scope.installationId,
        viewer: { id: "owner", displayName: "Owner", role: "owner", toolMode: "full" },
        threads: { items: [] },
        catalogCursor: "catalog",
        catalog: { kind: "unchanged", revision: "catalog" },
      }}
      upload={async () => {}}
      resourceUrl={(id) => id}
      onLogout={async () => {}}
    >
      {children}
    </WorkspaceProvider>,
  );
}
