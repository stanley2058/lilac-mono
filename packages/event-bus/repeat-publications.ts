import { isEventBusUnavailable } from "./event-bus-failure";
import { getTopicForType, type LilacBus } from "./lilac-bus";
import { lilacEventTypes } from "./lilac-spec";
import { repeatWhileUnavailable } from "./repeat-while-unavailable";

/**
 * The adapters do not wait for one event before they publish the next, and a reader must not see an edit or a deletion
 * before its message. Other callers wait where order matters, so their events need no round trip of their own each.
 */
const ALWAYS_IN_LINE = "evt.adapter";

/**
 * Publishes each event again until Redis takes it or `signal` ends that. Events of one topic that wait for Redis
 * keep their order. A `cmd.request` is left out, because Core stores each one and publishes it from there.
 */
export function repeatPublications(bus: LilacBus, signal: AbortSignal): LilacBus {
  /** By topic, when the last publication in line has settled. */
  const lines = new Map<string, Promise<unknown>>();
  const ended = new Promise<void>((resolve) => {
    if (signal.aborted) resolve();
    signal.addEventListener("abort", () => resolve(), { once: true });
  });

  const waitInLine = async <T>(topic: string, publish: () => Promise<T>): Promise<T> => {
    const previous = lines.get(topic);
    const publication = (async () => {
      if (previous) await Promise.race([previous, ended]);
      return publish();
    })();
    const settled = Promise.allSettled([publication]);
    lines.set(topic, settled);
    await settled;
    if (lines.get(topic) === settled) lines.delete(topic);
    return publication;
  };

  return {
    ...bus,
    publish: async (type, data, options) => {
      const publish = () => bus.publish(type, data, options);
      if (type === lilacEventTypes.CmdRequestMessage) return publish();
      const topic: string | null =
        options?.topic ??
        getTopicForType(type, options?.headers).match<string | null>({
          ok: (value) => value,
          err: () => null,
        });
      if (topic === null) return publish();
      if (topic !== ALWAYS_IN_LINE && !lines.has(topic)) {
        const published = await publish();
        const isRefused = published.match({ ok: () => false, err: isEventBusUnavailable });
        if (!isRefused || signal.aborted) return published;
      }
      return waitInLine(topic, () => repeatWhileUnavailable(publish, { signal }));
    },
  };
}
