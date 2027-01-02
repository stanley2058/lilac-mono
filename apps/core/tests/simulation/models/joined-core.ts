import type { CoreConfig } from "@stanley2058/lilac-utils";
import type { NativeProduction } from "../native-production";
import type { Production } from "../production";
import type { Authority } from "./core-authority";
import type { CoreExtension, ExtendCore } from "./core-extension";
import { named, openNativePart } from "./native-pipeline";
import type { SimulatedWebServer } from "./web-server";

/** Gives a Core with Discord the native surface too: on the same bus, journal and runner, as production has them. */
export async function joinNative(
  context: Parameters<ExtendCore>[0],
  extension: CoreExtension,
  input: {
    readonly production: Production;
    readonly native: NativeProduction;
    readonly web: SimulatedWebServer;
    readonly config: CoreConfig;
    readonly authority: Authority;
  },
): Promise<CoreExtension> {
  const { eventBus } = input.production;
  const { CmdRequestMessage } = eventBus.lilacEventTypes;
  const part = await openNativePart({
    ...context,
    ...input,
    core: context.production,
    bus: named(context.bus, CmdRequestMessage, context.publications),
    workspace: () => extension.workspace ?? context.directory,
  });
  return {
    ...extension,
    parts: { createNative: part.create, ...extension.parts },
    releases: { "nativeInstallation.close": part.close, ...extension.releases },
    equip: (tools) => ({ ...part.runner(), ...extension.equip?.(tools) }),
  };
}
