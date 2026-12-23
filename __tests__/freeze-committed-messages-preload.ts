import { mock } from "bun:test";

const modulePath = `${import.meta.dir}/../packages/agent/message-clone.ts`;
const original = { ...(await import("../packages/agent/message-clone")) };

function freeze<T>(value: T): T {
  if (value === null || typeof value !== "object") return value;
  // The runtime cannot freeze a view with elements.
  if (ArrayBuffer.isView(value) || Object.isFrozen(value)) return value;
  Object.freeze(value);
  for (const entry of Object.values(value)) freeze(entry);
  return value;
}

/** Committed messages are shared without a copy, so a test must fail when code changes one. */
void mock.module(modulePath, () => ({
  ...original,
  commitMessage: (message: Parameters<typeof original.commitMessage>[0]) => {
    const committed = original.commitMessage(message);
    return original.isCommittedMessage(committed) ? freeze(committed) : committed;
  },
}));
