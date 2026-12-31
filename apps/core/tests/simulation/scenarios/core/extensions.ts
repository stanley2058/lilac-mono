import type { CoreExtension, ExtendCore } from "../../models/core-extension";
import { createCoreHeartbeat } from "../../models/core-heartbeat";
import { createCoreWatchdog } from "../../models/core-watchdog";
import type { CoreLife } from "./life";
import type { CoreState } from "./state";

/** The optional parts of Core that the parameters of the case ask for, besides those of its extra work. */
export async function extendCore(
  { parameters }: CoreState,
  life: CoreLife,
  extra: CoreExtension,
  context: Parameters<ExtendCore>[0],
): Promise<CoreExtension> {
  const { generation } = context;
  const extensions = [extra];
  if (parameters.watchdog === "on") {
    const unhealthy = (checks: string): void => life.unhealthy(generation, checks);
    extensions.push(createCoreWatchdog(context, unhealthy, extra.parts?.toolServer));
  }
  if (parameters.heartbeat && parameters.heartbeat !== "off")
    extensions.push(createCoreHeartbeat(context));
  return {
    ...extra,
    parts: Object.assign({}, ...extensions.map(({ parts }) => parts)),
    releases: Object.assign({}, ...extensions.map(({ releases }) => releases)),
    async prepare() {
      for (const { prepare } of extensions) await prepare?.();
    },
  };
}
