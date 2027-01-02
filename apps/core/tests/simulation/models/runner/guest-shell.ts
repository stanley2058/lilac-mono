import { running } from "../../engine/globals";

type Exec = (this: { sleepFn?: unknown }, command: string, options?: object) => unknown;

/** As far as this needs `just-bash`, in which restricted sessions run their commands. */
export type GuestShell = {
  readonly DefenseInDepthBox: { getInstance: unknown };
  readonly Bash: { readonly prototype: { exec: unknown } };
};

/** Its commands load when they first run, which would make the first case of a process unlike the others. */
export async function loadGuestShell(from: string): Promise<GuestShell> {
  const shell = (await import(Bun.resolveSync("just-bash", from))) as typeof import("just-bash");
  await new shell.Bash({ defenseInDepth: false }).exec(
    "echo 1 | head -n 1; sleep 0; echo 1 > file; cat file | tail -n 1; ln -s file link; printf '%.0s' $(seq 1 2)",
  );
  return shell;
}

function sleep(ms: number, signal: AbortSignal | undefined): Promise<void> {
  return new Promise((resolve) => {
    // test-wait-justification: the simulator's own clock, which takes no real time
    const timer = setTimeout(resolve, ms);
    const wake = (): void => {
      clearTimeout(timer);
      resolve();
    };
    signal?.addEventListener("abort", wake, { once: true });
  });
}

/**
 * Brings the shell under the time of the simulator. The module keeps the timers of the host from when it loads.
 * While a command runs, it also locks globals of the process, which here belong to the simulator, and a Core that
 * ends in the middle would never unlock them.
 */
export function installGuestShell({ DefenseInDepthBox, Bash }: GuestShell): () => void {
  const { getInstance } = DefenseInDepthBox;
  const exec = Bash.prototype.exec as Exec;
  DefenseInDepthBox.getInstance = () => null;
  Bash.prototype.exec = function (this: { sleepFn?: unknown }, command: string, options?: object) {
    if (running.getStore()) {
      const signal = options && (Reflect.get(options, "signal") as AbortSignal | undefined);
      this.sleepFn = (ms: number) => sleep(ms, signal);
    }
    return exec.call(this, command, options);
  };
  return () => {
    DefenseInDepthBox.getInstance = getInstance;
    Bash.prototype.exec = exec;
  };
}
