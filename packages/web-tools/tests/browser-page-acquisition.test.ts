import { EventEmitter } from "node:events";
import { describe, expect, it } from "bun:test";
import { createLogger } from "@stanley2058/lilac-utils";
import { Panic } from "better-result";

import { DefaultBrowserPageAcquisition } from "../src/web/browser-page-acquisition";
import { PageContent } from "../src/web/page-content";

function createAcquisition(
  close: () => Promise<void>,
  goto: () => Promise<void> = async () => {},
): DefaultBrowserPageAcquisition {
  const acquisition = new DefaultBrowserPageAcquisition(
    new PageContent(),
    createLogger({ module: "browser-page-acquisition-test" }),
  );
  Object.defineProperty(acquisition, "ensureBrowserContext", {
    value: async () => ({
      context: {
        newPage: async () => ({
          goto,
          evaluate: async () => {},
          content: async () => "<html><body>content</body></html>",
          close,
        }),
      },
    }),
  });
  return acquisition;
}

describe("browser page acquisition cleanup", () => {
  for (const closeFailure of [
    new Error("page close rejected while navigation remained pending"),
    new Panic({ message: "page close panicked while navigation remained pending" }),
  ]) {
    it(`observes ${closeFailure.name} from abort close before pending navigation settles`, async () => {
      const navigation = Promise.withResolvers<void>();
      const navigationStarted = Promise.withResolvers<void>();
      const closeStarted = Promise.withResolvers<void>();
      const acquisition = createAcquisition(
        () => {
          closeStarted.resolve();
          return Promise.reject(closeFailure);
        },
        async () => {
          navigationStarted.resolve();
          await navigation.promise;
        },
      );
      const controller = new AbortController();
      const unhandled: unknown[] = [];
      const onUnhandled = (reason: unknown) => unhandled.push(reason);
      process.on("unhandledRejection", onUnhandled);

      try {
        const pending = acquisition.acquire(
          { url: "https://example.com" },
          { signal: controller.signal },
        );
        const settledPending = Promise.allSettled([pending]);
        await navigationStarted.promise;
        controller.abort();
        await closeStarted.promise;
        await new Promise<void>((resolve) => setImmediate(resolve));

        expect(unhandled).toEqual([]);

        navigation.resolve();
        const [settled] = await settledPending;
        expect(settled?.status).toBe("rejected");
        if (settled?.status === "rejected") expect(settled.reason).toBe(closeFailure);
      } finally {
        navigation.resolve();
        process.off("unhandledRejection", onUnhandled);
      }
    });
  }
});

it("launches a new browser after the previous one crashed", async () => {
  const acquisition = new DefaultBrowserPageAcquisition(
    new PageContent(),
    createLogger({ module: "browser-page-acquisition-test" }),
  );
  const browsers: EventEmitter[] = [];
  Object.defineProperty(acquisition, "launchBrowser", {
    value: async () => {
      const browser = new EventEmitter();
      const label = `browser ${browsers.push(browser)}`;
      let connected = true;
      browser.once("disconnected", () => {
        connected = false;
      });
      return {
        browser,
        context: {
          newPage: async () => {
            if (!connected) throw new Error("Target page, context or browser has been closed");
            return {
              goto: async () => {},
              evaluate: async () => {},
              content: async () => `<html><body>${label}</body></html>`,
              close: async () => {},
            };
          },
        },
      };
    },
  });
  const load = () => acquisition.acquire({ url: "https://example.com" });
  const from = (label: string) => ({ isError: false, rawHtml: expect.stringContaining(label) });

  expect(await load()).toMatchObject(from("browser 1"));
  expect(await load()).toMatchObject(from("browser 1"));
  browsers[0]?.emit("disconnected");
  expect(await load()).toMatchObject(from("browser 2"));
});
