import { expect, spyOn, test } from "bun:test";

import {
  CANCEL_UNCONFIRMED,
  RunnerConnection,
  RunnerFailure,
  RunnerProcess,
} from "@stanley2058/lilac-remote-runner";
import { Result } from "better-result";

import { sshExecBash } from "../../src/ssh/ssh-exec";

const ignore = () => undefined;

function commandThat(ends: (command: RunnerProcess) => void): RunnerProcess {
  const command: RunnerProcess = new RunnerProcess(
    1,
    { acknowledge: ignore, terminate: () => ends(command), kill: ignore, release: ignore },
    ignore,
  );
  return command;
}

async function abortWhen(answer: () => Awaited<ReturnType<RunnerConnection["spawn"]>>) {
  const controller = new AbortController();
  using _spawn = spyOn(RunnerConnection.prototype, "spawn").mockImplementation(async () => {
    controller.abort();
    return answer();
  });
  return sshExecBash({ host: "h", cmd: "true", signal: controller.signal, maxOutputChars: 100 });
}

test("reports a cancellation only when the host confirmed the end of the command", async () => {
  const ended = await abortWhen(() =>
    Result.ok(
      commandThat((command) => {
        command.receiveExit({ code: 143, signal: "SIGTERM" });
        command.endOutput("stdout");
        command.endOutput("stderr");
      }),
    ),
  );
  expect(ended).toMatchObject({ aborted: true, exitCode: 143, errors: {} });

  const lost = await abortWhen(() => Result.ok(commandThat((command) => command.lose())));
  expect(lost).toMatchObject({
    aborted: false,
    errors: { connection: expect.stringContaining("The connection to h was lost") },
  });

  const givenUp = await abortWhen(() => Result.ok(commandThat((command) => command.release())));
  expect(givenUp).toMatchObject({
    aborted: false,
    errors: { connection: expect.stringContaining("h did not confirm that the command ended") },
  });

  const unanswered = await abortWhen(() =>
    Result.err(
      new RunnerFailure({ phase: "lost", code: CANCEL_UNCONFIRMED, message: "No answer" }),
    ),
  );
  expect(unanswered).toMatchObject({
    aborted: false,
    errors: { start: expect.stringContaining("No answer") },
  });
});
