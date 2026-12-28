import { localRunner } from "@stanley2058/lilac-remote-runner";
import { createLogger } from "@stanley2058/lilac-utils/logging";
import { formatTaggedErrorForLog } from "@stanley2058/lilac-utils/tagged-error-log";

const logger = createLogger({ module: "check-local-runner" });

/** Reports a runner that is missing or broken before the first tool call needs it. */
export async function checkLocalRunner(): Promise<void> {
  const home = await localRunner.home();
  home.match({
    ok: () => logger.debug("Local runner answered"),
    err: (failure) =>
      logger.error("The local runner does not work, so commands and file tools will fail", {
        ...formatTaggedErrorForLog(failure),
      }),
  });
}
