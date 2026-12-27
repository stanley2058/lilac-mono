import { afterAll, beforeAll, expect, test } from "bun:test";
import type { NativeThreadStore } from "../../../../packages/client/src/index";
import { BOUNDS, Lane, reportTo, type Report } from "./harness/audit";
import { Browser, type Measured, type Tab } from "./harness/browser";
import { poll } from "./harness/core";
import { check } from "./harness/known";
import { payload, verify, type Payload } from "./harness/payload";
import { Template, seedTurn } from "./harness/seed";

const KIB = 1024;
/** How long the page may take to show what Core has sent. */
const SHOWN_MS = 5_000;
/** A page that follows a long turn without loading it again gets about 300 KiB. */
const LONG_TURN_BYTES = 512 * KIB;

let browser: Browser;
let lane: Lane;
beforeAll(async () => {
  browser = await Browser.start();
  lane = await Lane.open("browser", { webRoot: browser.webRoot });
}, 120_000);

afterAll(async () => {
  await using cleanup = new AsyncDisposableStack();
  // Core serves the web app from the directory of the browser.
  cleanup.defer(() => browser?.close());
  if (lane) check("close", await lane.close());
}, 120_000);

async function measure(id: string, tab: Tab, report: Report): Promise<Measured> {
  const measured = await tab.measure();
  const { frozenMs, receivedBytes, calls } = measured;
  const most = Object.entries(calls)
    .toSorted((one, other) => other[1] - one[1])
    .slice(0, 3)
    .map(([method, count]) => `${count} ${method}`);
  console.log(
    `browser/${id}: page frozen for ${frozenMs} ms, received ${Math.round(receivedBytes / KIB)} KiB, most calls ${most.join(", ") || "none"}`,
  );
  if (frozenMs > BOUNDS.stallMs) report("STALL", `the page was frozen for ${frozenMs} ms`);
  return measured;
}

/** Checks that the page shows `part` of an answer before Core has all of it. */
async function checkGrowth(
  id: string,
  thread: string,
  tab: Tab,
  part: string,
  report: Report,
): Promise<void> {
  const growing = await Promise.race([
    tab.shows(part, 60_000).then((ms) => ms !== undefined),
    answered(id, thread).then(() => false),
  ]);
  if (!growing) report("STALL", "the page does not show the answer while it grows");
}

/** The page shows 224 KiB of a turn, and the rest on request. Returns whether it already has the rest. */
async function loadMore(tab: Tab): Promise<boolean> {
  const more = tab.page.getByRole("button", { name: "Load more of this turn" });
  if (!(await more.isVisible())) return true;
  await more.click();
  return false;
}

/** Checks that the page shows all of an answer that Core has, and what that took. */
async function checkPage(
  id: string,
  tab: Tab,
  sent: { readonly end: string; readonly records?: Payload },
  report: Report,
): Promise<Measured> {
  const began = performance.now();
  const shown = await poll(async () => {
    if (await tab.shows(sent.end, 1_000)) return true;
    await loadMore(tab);
    return false;
  }, 120_000);
  const waitedMs = performance.now() - began;
  if (!shown) report("STUCK", "the page does not show the end of the answer");
  else if (waitedMs > SHOWN_MS)
    report("STALL", `the page showed the end ${Math.round(waitedMs)} ms after Core had it`);
  for (const { verdict, detail } of sent.records ? verify(sent.records, await tab.text()) : [])
    report(verdict, `the page: ${detail}`);
  const measured = await measure(id, tab, report);
  const refused = measured.closes.filter((code) => code >= 4_000);
  if (refused.length) report("FAILED", `Core closed the connection with ${refused.join(", ")}`);
  return measured;
}

const record = (index: number) => `[r${String(index).padStart(7, "0")} `;

/** The page shows the whole of `records` when it shows this. */
function whole(records: Payload) {
  return { end: record(records.records - 1), records };
}

/** The last turn of a thread, when Core has sent it. */
function lastTurn(store: NativeThreadStore) {
  const slot = store.get(store.slotIds.at(-1) ?? "");
  return slot?.kind === "ready" ? slot : undefined;
}

const isActive = (state: string | undefined) => state === "running" || state === "pending";

/** How much Core has sent of an answer that goes on. */
function streamedLength(store: NativeThreadStore): number {
  const turn = lastTurn(store);
  return isActive(turn?.state) ? JSON.stringify(turn?.messages).length : 0;
}

/** Waits until Core has the whole answer, which the lane checks by itself. */
async function answered(id: string, thread: string): Promise<void> {
  await poll(() => lane.core.model.forScenario(id).length > 0, 10_000);
  const store = lane.session.watch(thread);
  await poll(() => {
    const turn = lastTurn(store);
    return turn !== undefined && !isActive(turn.state);
  }, 120_000);
}

/** Runs one turn with an answer that an open page shows. */
async function answerTest(
  id: string,
  text: string,
  options: {
    readonly records?: Payload;
    readonly end: string;
    readonly durationMs?: number;
    readonly toolFirst?: boolean;
    /** What the page has to show before the answer ends. */
    readonly part?: string;
    readonly during?: (tab: Tab, report: Report) => Promise<void>;
    readonly after?: (tab: Tab, report: Report) => Promise<void>;
  },
): Promise<void> {
  const { records, durationMs, part, during } = options;
  const thread = await lane.session.createThread(id);
  const tab = await browser.open(lane, thread);
  const { findings } = await lane.run({
    id,
    thread,
    payloadBytes: text.length,
    expected: records?.text === text ? records : undefined,
    modelCalls: options.toolFirst ? 2 : 1,
    script: (_request, model) => {
      if (options.toolFirst && model.step === 0)
        return { toolCalls: [{ name: "bash", args: { command: "true" } }] };
      return { text, pace: durationMs ? { delta: 64, durationMs } : undefined };
    },
    fault: async (_core, report) => {
      if (part) await checkGrowth(id, thread, tab, part, report);
      await during?.(tab, report);
      await answered(id, thread);
      await checkPage(id, tab, options, report);
      await options.after?.(tab, report);
      await tab.close();
    },
  });
  check(id, findings);
}

test("a long answer that streams", async () => {
  const records = payload("paragraphs", 220 * KIB);
  const part = record(1_000);
  await answerTest("browser-stream", records.text, {
    ...whole(records),
    durationMs: 15_000,
    toolFirst: true,
    part,
    during: async ({ page }) => {
      const response = page.locator(".agent-response");
      const body = await response
        .locator("[data-citation-text]", { hasText: part })
        .evaluateHandle((node) => node);
      await response
        .locator('[data-ui="message-controls"]')
        .waitFor({ state: "attached", timeout: 60_000 });
      expect(await body.evaluate((node) => node.isConnected)).toBe(true);
    },
  });
});

test("a page that loses its connection while an answer streams", async () => {
  const records = payload("paragraphs", 48 * KIB);
  await answerTest("browser-reconnect", records.text, {
    ...whole(records),
    durationMs: 10_000,
    part: record(100),
    during: async (tab) => {
      await tab.offline();
      // test-wait-justification: this is how long the network is gone
      await Bun.sleep(4_000);
      if ((await tab.text()).includes(record(400))) throw new Error("The page was not offline");
      await tab.online();
    },
  });
});

test("an answer with a large table", async () => {
  const records = payload("lines", 240 * KIB);
  const rows = records.text.replaceAll(/^.+$/gmu, "| $& | note |");
  await answerTest("browser-table", `| Record | Note |\n| --- | --- |\n${rows}`, whole(records));
});

test("an answer with a large code block", async () => {
  const records = payload("lines", 160 * KIB);
  const text = `\`\`\`text\n${records.text}\n\`\`\``;
  await answerTest("browser-code", text, whole(records));
});

test("an answer with emphasis that never closes", async () => {
  const text = `${"*a_".repeat(8_000)}\n\nThe end.`;
  await answerTest("browser-emphasis", text, { end: "The end." });
});

test("an answer with many links to conversations", async () => {
  const threads: string[] = [];
  for (let index = 0; index < 200; index++) {
    threads.push(await lane.session.createThread(`Linked ${index}`));
    // test-wait-justification: Core closes a connection that sends more than 120 messages in a second
    await Bun.sleep(10);
  }
  const text = threads
    .map((thread, index) => `- [Linked ${index}](/?ref=native:${thread})`)
    .join("\n");
  await answerTest("browser-links", `${text}\n\nThe end.`, { end: "The end." });
});

test("a page that opens while other threads stream", async () => {
  const id = "browser-open-busy";
  const opened = await lane.session.createThread("Opened thread");
  const expected = payload("paragraphs", 128 * KIB);
  const checked = Promise.withResolvers<void>();
  const others = lane.core.model.script("others", () => ({
    text: expected.text.repeat(4),
    pace: { delta: 64, durationMs: 64_000, until: checked.promise },
  }));
  const small = payload("paragraphs", 16 * KIB);
  const later = lane.core.model.script("later", () => ({
    text: small.text,
    pace: { delta: 64, durationMs: 4_000 },
  }));
  const { findings } = await lane.run({
    id,
    expected,
    modelCalls: 1,
    payloadBytes: 5 * expected.text.length,
    script: () => ({ text: expected.text, pace: { delta: 64, durationMs: 16_000 } }),
    fault: async (_core, report) => {
      await using cleanup = new AsyncDisposableStack();
      // With one thread, the page sometimes gets everything between two changes.
      const threads = await Promise.all(
        Array.from({ length: 4 }, (_, index) => lane.session.createThread(`Other ${index}`)),
      );
      const ask = (thread: string, text: string) => {
        const answer = lane.ask(thread, text, 60_000);
        const settled = Promise.allSettled([answer]);
        // Otherwise a case that fails leaves its load to the next one.
        cleanup.defer(async () => void (await settled));
        return answer;
      };
      const answers = threads.map((thread) => ask(thread, `${others} go`));
      cleanup.defer(() => checked.resolve());
      const stores = threads.map((thread) => lane.session.watch(thread));
      const lengths = () => stores.map(streamedLength);
      const allGrewSince = (before: number[]) =>
        lengths().every((length, index) => length > before[index]!);
      const grewAt: number[] = [];
      for (const store of stores) {
        let length = 0;
        const unsubscribe = store.subscribe(() => {
          if (streamedLength(store) > length) grewAt.push(Date.now());
          length = streamedLength(store);
        });
        cleanup.defer(unsubscribe);
      }
      if (!(await poll(() => Math.min(...lengths()) > 5 * KIB, 10_000)))
        throw new Error("The other threads do not stream");
      const openWhileOneGrows = async () => {
        const tab = await browser.open(lane, opened);
        const { from, to } = tab.loading;
        if (grewAt.some((at) => at >= from && at <= to)) return tab;
        await tab.close();
      };
      // Core sends a growing answer about every 500 ms, and a page can open between those of all four.
      let tab = await openWhileOneGrows();
      for (let more = 4; !tab && more > 0; more--) tab = await openWhileOneGrows();
      if (!tab) throw new Error("The other threads did not stream while the page opened");
      cleanup.adopt(tab, (tab) => tab.close());
      const open = lengths();
      // test-wait-justification: this is how long the page is watched
      await Bun.sleep(5_000);
      if (!allGrewSince(open))
        throw new Error("The other threads did not stream while the page was watched");
      const loads = (await measure(id, tab, report)).calls["/bootstrap/get"] ?? 0;
      if (loads === 0) throw new Error("The page did not load");
      if (loads > 5) report("AMPLIFY", `the page loaded everything ${loads} times in 5 s`);
      const answer = ask(opened, `${later} go`);
      await checkGrowth("later", opened, tab, record(20), report);
      await answer;
      await checkPage(id, tab, whole(small), report);
      checked.resolve();
      await Promise.all(answers);
    },
  });
  check(id, findings);
});

test("a page that opens in the middle of a long turn", async () => {
  const id = "browser-open-long-turn";
  const thread = await lane.session.createThread(id);
  const steps = { before: 140, after: 60 };
  const start = "The work begins.";
  const half = "Half of the work is done.";
  const end = "All of the work is done.";
  const texts = new Map([
    [0, start],
    [steps.before + steps.after / 2, half],
  ]);
  const caughtUp = Promise.withResolvers<void>();
  const { findings } = await lane.run({
    id,
    thread,
    payloadBytes: 200 * KIB,
    modelCalls: steps.before + steps.after + 1,
    budgetMs: 120_000,
    script: async (_request, model) => {
      if (model.step === steps.before) await caughtUp.promise;
      // test-wait-justification: the turn must go on while the page loads it
      if (model.step > steps.before) await Bun.sleep(200);
      if (model.step === steps.before + steps.after) return { text: end };
      return {
        text: texts.get(model.step),
        toolCalls: [{ name: "bash", args: { command: "true" } }],
      };
    },
    fault: async (_core, report) => {
      const store = lane.session.watch(thread);
      const stored = await poll(
        () => (lastTurn(store)?.messages.length ?? 0) >= steps.before,
        60_000,
      );
      if (!stored) report("STUCK", "Core did not store the tool calls");
      const tab = await browser.open(lane, thread);
      caughtUp.resolve();
      await checkGrowth(id, thread, tab, half, report);
      await answered(id, thread);
      const { calls, receivedBytes } = await checkPage(id, tab, { end }, report);
      if (!(await poll(() => loadMore(tab), 20_000)))
        report("STUCK", "the page does not load the whole turn");
      // The page folds the steps of a turn that has ended.
      await tab.page.locator('button[data-ui="work-summary"]').click();
      for (const text of [start, half])
        if (!(await tab.shows(text, 5_000)))
          report("LOSS", `the page does not show ${JSON.stringify(text)}`);
      const loads = calls["/streams/sync"] ?? 0;
      if (loads > 5 || receivedBytes > LONG_TURN_BYTES)
        report(
          "AMPLIFY",
          `${steps.after} tool calls made the page load the thread ${loads} times, ${Math.round(receivedBytes / KIB)} KiB`,
        );
      await tab.close();
    },
  });
  check(id, findings);
});

test("a draft while the page stores an answer", async () => {
  const draft = "A draft to keep";
  await answerTest("browser-draft-slow-storage", "The end.", {
    end: "The end.",
    during: async (tab, report) => {
      await tab.slowStorage(10_000);
      await tab.shows("The end.", 10_000);
      await tab.compose(draft);
      // test-wait-justification: the page stores a draft 400 ms after the last key
      await Bun.sleep(1_000);
      await tab.page.reload();
      if (!(await tab.shows(draft, 5_000))) report("LOSS", "the page lost the draft");
    },
  });
});

test("the composer respects search focus taken while it mounts", async () => {
  const thread = await lane.session.createThread("browser-search-focus");
  const tab = await browser.open(lane, thread);
  await using cleanup = new AsyncDisposableStack();
  cleanup.defer(() => tab.close());
  const { page } = tab;
  const editor = '[aria-label="Message"][contenteditable="true"]';
  await page.locator(`${editor}:focus`).waitFor();

  // Take focus as soon as the editor appears, before TipTap's next animation frame.
  await page.addInitScript((selector) => {
    const observer = new MutationObserver(() => {
      const search = document.querySelector<HTMLInputElement>(
        '[aria-label="Search conversations"]',
      );
      if (!search || !document.querySelector(selector)) return;
      observer.disconnect();
      search.focus();
    });
    observer.observe(document, { attributes: true, childList: true, subtree: true });
  }, editor);
  await page.reload();
  await page.locator(editor).waitFor();
  await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));
  await page.keyboard.insertText("nightingale");
  expect(await page.getByLabel("Search conversations").inputValue()).toBe("nightingale");
  expect(await page.locator(editor).textContent()).toBe("");
});

test("clearing a search does not request its results again", async () => {
  const thread = await lane.session.createThread("browser-search");
  const tag = lane.core.model.script("search", () => ({ text: "The nightingale sings." }));
  await lane.ask(thread, `${tag} Which bird?`, 30_000);
  const tab = await browser.open(lane, thread);
  await using cleanup = new AsyncDisposableStack();
  cleanup.defer(() => tab.close());
  const { page } = tab;
  const search = page.getByLabel("Search conversations");
  const results = page.getByRole("list", { name: "Search results" });
  await page.locator('[aria-label="Message"][contenteditable="true"]').waitFor();
  await search.click();
  await search.fill("nightingale");
  await results
    .getByRole("button", { name: /nightingale/i })
    .first()
    .waitFor();
  await page.getByRole("button", { name: "Clear search" }).click();
  await page.locator("[data-dm-card]").waitFor();
  expect((await tab.measure()).calls["/search/query"]).toBe(1);
});

test("sending before the draft notification clears the composer", async () => {
  const thread = await lane.session.createThread("browser-send-clear");
  const tag = lane.core.model.script("send-clear", () => ({ text: "Message received." }));
  const tab = await browser.open(lane, thread);
  await using cleanup = new AsyncDisposableStack();
  cleanup.defer(() => tab.close());
  const { page } = tab;
  const editor = page.locator('[aria-label="Message"][contenteditable="true"]');
  await editor.focus();
  // Paste and submit before TanStack Query delivers the intermediate nonempty draft.
  await page.clock.install();
  await page.clock.pauseAt(new Date(Date.now() + 1_000));
  await page.keyboard.insertText(`${tag} First message.`);
  await page.keyboard.press("Enter");
  expect(await editor.textContent()).toBe("");
  await page.keyboard.insertText("Second message.");
  await page.clock.resume();
  await page.getByText("Message received.", { exact: true }).last().waitFor();
  expect(await editor.textContent()).toBe("Second message.");
});

test("switching drafts does not open completions from the previous caret", async () => {
  const thread = await lane.session.createThread("browser-draft-completions");
  const tab = await browser.open(lane, thread);
  await using cleanup = new AsyncDisposableStack();
  cleanup.defer(() => tab.close());
  const { page } = tab;
  const editor = page.locator('[aria-label="Message"][contenteditable="true"]');
  const dm = page.locator("[data-dm-card]");
  const completions = page.locator("#composer-completions");
  await dm.click();
  await page.waitForURL("**/dm");
  await tab.compose("second draft");
  await page.goBack();
  await page.waitForURL(`**/threads/${thread}`);
  await tab.compose("first draft /");
  await completions.waitFor();
  await editor.press("Control+Home");
  await completions.waitFor({ state: "hidden" });
  await dm.click();
  await editor.getByText("second draft", { exact: true }).waitFor();
  const send = page.getByRole("button", { name: "Send message", exact: true });
  await send.click({ trial: true });
  expect(await completions.isVisible()).toBe(false);
});

test("moving a file in a saved thread keeps the draft caret and undo history", async () => {
  const thread = await lane.session.createThread("browser-attachment-paste");
  const tab = await browser.open(lane, thread);
  await using cleanup = new AsyncDisposableStack();
  cleanup.defer(() => tab.close());
  const { page } = tab;
  const editor = page.locator('[aria-label="Message"][contenteditable="true"]');
  const chip = editor.locator('[data-ui="composer-attachment-chip"][data-state="ready"]');
  await editor.focus();
  await page.locator('input[type="file"][aria-label="Attach files"]').setInputFiles({
    name: "draft.txt",
    mimeType: "text/plain",
    buffer: Buffer.from("test"),
  });
  await chip.waitFor();
  await editor.press("Control+End");
  await page.keyboard.insertText("hello world");
  const original = await editor.textContent();

  // Exercise the composer's clipboard format without touching the system clipboard.
  const clipboard = await page.evaluateHandle(() => new DataTransfer());
  const transfer = (type: "cut" | "paste") =>
    editor.evaluate(
      async (element, { type, clipboardData }) => {
        const selection = document.getSelection()!;
        const changed = new Promise<void>((resolve) =>
          document.addEventListener("selectionchange", () => resolve(), { once: true }),
        );
        if (type === "cut") {
          const range = document.createRange();
          range.selectNode(element.querySelector("[data-composer-badge]")!);
          selection.removeAllRanges();
          selection.addRange(range);
        } else {
          const text = element.querySelector("p")!.firstChild!;
          selection.collapse(text, text.textContent!.indexOf("hello world") + 3);
        }
        await changed;
        const event = new ClipboardEvent(type, { clipboardData, bubbles: true, cancelable: true });
        element.dispatchEvent(event);
        return event.defaultPrevented;
      },
      { type, clipboardData: clipboard },
    );
  expect(await transfer("cut")).toBe(true);
  await chip.waitFor({ state: "detached" });
  expect(await transfer("paste")).toBe(true);
  await chip.waitFor();
  await editor.press("Shift+End");
  expect(await page.evaluate(() => document.getSelection()?.toString())).toBe("lo world");
  await editor.press("Control+z");
  await chip.waitFor({ state: "detached" });
  await editor.press("Control+z");
  await chip.waitFor();
  expect(await editor.textContent()).toBe(original);
});

test("a draft in a browser without space", async () => {
  const id = "browser-no-space";
  const records = payload("paragraphs", 64 * KIB);
  const draft = "A draft to keep";
  await answerTest(id, records.text, {
    ...whole(records),
    during: async (tab) => {
      await tab.compose(draft);
      // test-wait-justification: the page stores a draft 400 ms after the last key
      await Bun.sleep(1_000);
      await tab.page.reload();
      if (!(await tab.shows(draft, 10_000))) throw new Error("The page did not store the draft");
      await tab.fillStorage();
    },
    after: async (tab, report) => {
      await tab.compose(" and more");
      if (!(await tab.shows("could not save your draft", 5_000)))
        report("FAILED", "the page does not say that it cannot store the draft");
      await tab.page.reload();
      await tab.shows(whole(records).end, 20_000);
      if (!(await tab.shows(draft, 5_000))) report("LOSS", "the page lost the draft");
    },
  });
});

test("opening the design system preserves a live chat without loading hidden history", async () => {
  const id = "browser-gallery";
  const thread = await lane.session.createThread(id);
  const template = await Template.record(lane.core, () => seedTurn(lane, thread));
  const report = reportTo([]);
  await lane.stop(report);
  await template.extend(thread, 100);
  await lane.start(report);
  const tab = await browser.open(lane, thread);
  await using cleanup = new AsyncDisposableStack();
  cleanup.defer(() => tab.close());
  const { page } = tab;
  const editor = page.locator('[aria-label="Message"][contenteditable="true"]');
  await tab.shows("An old answer.", 20_000);
  await tab.compose("draft");
  await page.getByRole("button", { name: "Settings", exact: true }).click({ button: "right" });
  await page.getByRole("menuitem", { name: "Design", exact: true }).click();
  const gallery = page.getByRole("main", { name: "Foundations" });
  await gallery.waitFor();
  expect(await gallery.locator(".ds-section").count()).toBe(1);
  await tab.measure();
  const tag = lane.core.model.script("gallery", () => ({ text: "A fresh answer." }));
  await lane.ask(thread, `${tag} Another question.`, 30_000);
  await page.getByRole("link", { name: "Controls", exact: true }).click();
  await page.getByRole("main", { name: "Controls" }).locator("#controls").waitFor();
  expect((await tab.measure()).calls["/streams/hydrate"] ?? 0).toBe(0);
  await page.getByRole("link", { name: "Back to chat" }).click();
  await page.getByText("A fresh answer.", { exact: true }).last().waitFor();
  expect(await editor.textContent()).toBe("draft");
  await editor.press("Control+z");
  expect(await editor.textContent()).toBe("");
});

async function openDesign(page: Tab["page"]) {
  await page.getByRole("button", { name: "Settings", exact: true }).click({ button: "right" });
  await page.getByRole("menuitem", { name: "Design", exact: true }).click();
  await page.locator("#foundations").waitFor();
}

function scrollToBlock(node: Element) {
  const element = node.closest("[data-timeline-viewport]")!;
  const line = element.querySelector(".chat-sticky-header")!.getBoundingClientRect().bottom;
  const before = element.scrollTop;
  element.scrollTop += node.getBoundingClientRect().top + 5 - line;
  if (element.scrollTop === before) return;
  return new Promise<void>((resolve) =>
    element.addEventListener("scroll", () => resolve(), { once: true }),
  );
}

// Simulate reflow without changing the row's total height or its ID.
function moveReadingBlock(node: Element) {
  if (!(node instanceof HTMLElement)) throw new Error("Missing reading block");
  node.style.position = "relative";
  node.style.top = "20px";
}

test("a history page arriving in Design preserves the iPhone reading position", async () => {
  const thread = await lane.session.createThread("browser-hidden-history");
  const template = await Template.record(lane.core, () => seedTurn(lane, thread));
  const report = reportTo([]);
  await lane.stop(report);
  await template.extend(thread, 100);
  await lane.start(report);
  const tab = await browser.open(lane, thread);
  await using cleanup = new AsyncDisposableStack();
  cleanup.defer(() => tab.close());
  const { page } = tab;
  await page.addInitScript(() => {
    Object.defineProperty(navigator, "userAgent", { value: "iPhone" });
  });
  let delay = false;
  let resume: (() => void) | undefined;
  await page.routeWebSocket("**/*", (socket) => {
    const server = socket.connectToServer();
    socket.onMessage((message) => {
      if (delay && typeof message === "string" && message.includes('"/streams/hydrate"')) {
        delay = false;
        resume = () => server.send(message);
        return;
      }
      server.send(message);
    });
  });
  await page.setViewportSize({ width: 1280, height: 660 });
  await page.reload();
  const viewport = page.locator("[data-timeline-viewport][data-bottom-origin]");
  await viewport.getByText("An old answer.", { exact: true }).last().waitFor();
  delay = true;
  await viewport.evaluate((element) => {
    element.dispatchEvent(new WheelEvent("wheel", { deltaY: -1620, bubbles: true }));
    element.scrollTop = -1620;
  });
  const pending = await poll(() => !!resume, 10_000);
  if (!pending || !resume) throw new Error("Expected an earlier page request");
  const turnId = await viewport.evaluate((element) => {
    const line = element.getBoundingClientRect().top + element.clientHeight / 2;
    const turn = [...element.querySelectorAll<HTMLElement>("[data-turn-id]")].find(
      (node) => node.getBoundingClientRect().bottom > line,
    );
    if (!turn) throw new Error("No visible turn");
    return turn.dataset.turnId;
  });
  const turn = viewport.locator('[data-turn-id="' + turnId + '"]');
  await turn.locator('button[data-ui="work-summary"]').click();
  const block = turn.locator('[data-ui="expanded-work"]').getByText("Looking.", { exact: true });
  await block.waitFor();
  await block.evaluate(scrollToBlock);
  const original = await block.evaluateHandle((node) => node);
  const before = await original.evaluate((node) => node.getBoundingClientRect().top);
  const height = await viewport
    .locator("[data-timeline-canvas]")
    .evaluate((node) => (node as HTMLElement).style.height);
  await openDesign(page);
  await original.evaluate(moveReadingBlock);
  await page.setViewportSize({ width: 1280, height: 760 });
  resume();
  await page.waitForFunction(
    (old) => document.querySelector<HTMLElement>("[data-timeline-canvas]")?.style.height !== old,
    height,
  );
  expect(await original.evaluate((node) => node.isConnected)).toBe(true);
  await page.getByRole("link", { name: "Back to chat" }).click();
  await viewport.waitFor();
  expect(await original.evaluate((node) => node.isConnected)).toBe(true);
  const top = await original.evaluate((node) => node.getBoundingClientRect().top);
  expect(Math.abs(top - before)).toBeLessThanOrEqual(1);
});

test("the iPhone timeline keeps the reading line or follows the end as the viewport resizes", async () => {
  const thread = await lane.session.createThread("browser-viewport-height");
  const tag = lane.core.model.script("height", () => ({
    text: "Reading here.\n\n" + "Another paragraph.\n\n".repeat(5),
  }));
  for (let i = 0; i < 8; i++) await lane.ask(thread, `${tag} Question ${i}`, 30_000);
  const tab = await browser.open(lane, thread);
  await using cleanup = new AsyncDisposableStack();
  cleanup.defer(() => tab.close());
  const { page } = tab;
  await page.addInitScript(() => {
    Object.defineProperty(navigator, "userAgent", { value: "iPhone" });
  });
  await page.reload();
  const viewport = page.locator("[data-timeline-viewport][data-bottom-origin]");
  const paragraphs = viewport.getByText("Reading here.", { exact: true });
  await paragraphs.last().waitFor();
  const resize = async (height: number) => {
    const old = await viewport.evaluate((node) => node.clientHeight);
    await page.setViewportSize({ width: 1280, height });
    await viewport.evaluate(
      (node, before) =>
        new Promise<void>((resolve) => {
          const observer = new ResizeObserver(() => {
            if (node.clientHeight === before) return;
            observer.disconnect();
            resolve();
          });
          observer.observe(node);
        }),
      old,
    );
  };
  await resize(750);
  expect(await viewport.evaluate((node) => node.scrollTop)).toBe(0);
  await viewport.evaluate((node) => {
    node.dispatchEvent(new WheelEvent("wheel", { deltaY: -700, bubbles: true }));
    node.scrollTop = node.clientHeight - node.scrollHeight + 20;
    return new Promise<void>((resolve) =>
      node.addEventListener("scroll", () => resolve(), { once: true }),
    );
  });
  await page.getByRole("button", { name: "Scroll to end" }).waitFor();
  const first = await paragraphs.first().evaluateHandle((node) => node);
  const nearTop = await first.evaluate((node) => node.getBoundingClientRect().top);
  // Two visual viewport events can leave the same final height before ResizeObserver runs.
  await viewport.evaluate((node) => {
    const height = node.clientHeight;
    node.style.flex = "none";
    node.style.height = height + 150 + "px";
    window.visualViewport!.dispatchEvent(new Event("resize"));
    void node.scrollTop;
    node.style.removeProperty("height");
    node.style.removeProperty("flex");
    window.visualViewport!.dispatchEvent(new Event("resize"));
  });
  expect(
    Math.abs((await first.evaluate((node) => node.getBoundingClientRect().top)) - nearTop),
  ).toBeLessThanOrEqual(1);
  await resize(900);
  expect(
    Math.abs((await first.evaluate((node) => node.getBoundingClientRect().top)) - nearTop),
  ).toBeLessThanOrEqual(1);
  // Growth above the reader changes the offset from the top without a native scroll event.
  const second = await paragraphs.nth(1).evaluateHandle((node) => node);
  await second.evaluate(scrollToBlock);
  const secondTop = () => second.evaluate((node) => node.getBoundingClientRect().top);
  const beforeGrowth = await secondTop();
  const row = await second.evaluateHandle((node) => node.closest<HTMLElement>("[data-index]")!);
  const transform = await row.evaluate((node) => {
    (node.previousElementSibling as HTMLElement).style.paddingBottom = "60px";
    return node.style.transform;
  });
  await page.waitForFunction(({ row, transform }) => row.style.transform !== transform, {
    row,
    transform,
  });
  await resize(1550);
  expect(Math.abs((await secondTop()) - beforeGrowth)).toBeLessThanOrEqual(1);
  await resize(900);
  const paragraph = await paragraphs.nth(3).evaluateHandle((node) => node);
  await paragraph.evaluate(scrollToBlock);
  const top = () => paragraph.evaluate((node) => node.getBoundingClientRect().top);
  const before = await top();
  for (const height of [750, 950, 900]) {
    await resize(height);
    expect(await paragraph.evaluate((node) => node.isConnected)).toBe(true);
    expect(Math.abs((await top()) - before)).toBeLessThanOrEqual(1);
  }
  await openDesign(page);
  await page.setViewportSize({ width: 1280, height: 750 });
  await page.getByRole("link", { name: "Back to chat" }).click();
  await viewport.waitFor();
  expect(await paragraph.evaluate((node) => node.isConnected)).toBe(true);
  expect(Math.abs((await top()) - before)).toBeLessThanOrEqual(1);

  const readNearEnd = () =>
    viewport.evaluate((node) => {
      node.dispatchEvent(new WheelEvent("wheel", { deltaY: -120, bubbles: true }));
      node.scrollTop = -120;
      return new Promise<void>((resolve) =>
        node.addEventListener("scroll", () => resolve(), { once: true }),
      );
    });
  const settleResize = async (height: number) => {
    await resize(height);
    await page.waitForFunction(
      () => !document.querySelector<HTMLElement>("[data-timeline-canvas]")?.style.marginBottom,
    );
  };
  // A resize can land within the follow threshold or temporarily pass the last message.
  await readNearEnd();
  for (const height of [869, 900, 950]) {
    await settleResize(height);
    await settleResize(750);
    expect(await viewport.evaluate((node) => node.scrollTop)).toBe(-120);
  }
  await viewport.evaluate((node) =>
    node.dispatchEvent(new TouchEvent("touchstart", { bubbles: true })),
  );
  await resize(950);
  expect(
    await viewport.locator("[data-timeline-canvas]").evaluate((node) => node.style.marginBottom),
  ).toBe("120px");
  await openDesign(page);
  await viewport.evaluate((node) =>
    node.dispatchEvent(new TouchEvent("touchend", { bubbles: true })),
  );
  await page.setViewportSize({ width: 1280, height: 750 });
  await page.getByRole("link", { name: "Back to chat" }).click();
  await viewport.waitFor();
  expect(await viewport.evaluate((node) => node.scrollTop)).toBe(-120);

  await settleResize(870);
  const editor = viewport.locator('[aria-label="Message"][contenteditable="true"]');
  await editor.dispatchEvent("wheel", { deltaY: 60 });
  await settleResize(750);
  expect(await viewport.evaluate((node) => node.scrollTop)).toBe(-120);

  const swipe = (...moves: [number, number, number?][]) =>
    viewport.evaluate((node, moves) => {
      const touch = (clientX: number, clientY: number, identifier = 0) =>
        new Touch({ identifier, target: node, clientX, clientY });
      const send = (type: string, touches: Touch[]) =>
        node.dispatchEvent(new TouchEvent(type, { touches, bubbles: true }));
      send("touchstart", [touch(200, 200)]);
      for (const [x, y, fingers] of moves) {
        const touches = [touch(200 + x, 200 + y)];
        if (fingers === 2) touches.push(touch(300, 300, 1));
        send("touchmove", touches);
      }
      send("touchend", []);
    }, moves);
  await settleResize(950);
  await swipe([60, -2], [1, -4]);
  await swipe([2, -60, 2], [6, -60]);
  await viewport.dispatchEvent("wheel", { deltaX: 60, deltaY: 2 });
  await settleResize(750);
  expect(await viewport.evaluate((node) => node.scrollTop)).toBe(-120);
  await settleResize(950);
  await swipe([2, -60]);
  await settleResize(750);
  expect(await viewport.evaluate((node) => node.scrollTop)).toBe(0);

  await readNearEnd();
  await viewport.evaluate((node) =>
    node.dispatchEvent(new TouchEvent("touchstart", { bubbles: true })),
  );
  await resize(870);
  await viewport.evaluate((node) => {
    node.dispatchEvent(new WheelEvent("wheel", { deltaY: 100, bubbles: true }));
    node.dispatchEvent(new TouchEvent("touchend", { bubbles: true }));
  });
  expect(await viewport.evaluate((node) => node.scrollTop)).toBe(0);
  await settleResize(750);
  expect(await viewport.evaluate((node) => node.scrollTop)).toBe(0);

  for (const key of ["End", "PageDown", "ArrowDown", " "]) {
    await readNearEnd();
    await settleResize(870);
    await viewport.dispatchEvent("keydown", { key });
    await settleResize(750);
    expect(await viewport.evaluate((node) => node.scrollTop)).toBe(0);
  }

  await editor.focus();
  await page.locator('input[type="file"][aria-label="Attach files"]').setInputFiles({
    name: "reading.txt",
    mimeType: "text/plain",
    buffer: Buffer.from("A long preview.\n".repeat(150)),
  });
  await editor.locator('[data-ui="composer-attachment-chip"][data-state="ready"]').waitFor();
  await swipe([2, 60]);
  await readNearEnd();
  await settleResize(950);
  await editor.getByLabel("Preview reading.txt").click();
  const preview = page.locator(".resource-preview-dialog");
  await preview.waitFor();
  await preview.evaluate((node) => {
    const point = (clientY: number) =>
      new Touch({ identifier: 1, target: node, clientX: 200, clientY });
    node.dispatchEvent(new TouchEvent("touchstart", { touches: [point(300)], bubbles: true }));
    node.dispatchEvent(new TouchEvent("touchmove", { touches: [point(180)], bubbles: true }));
    node.dispatchEvent(new TouchEvent("touchend", { bubbles: true }));
  });
  await page.keyboard.press("Escape");
  await preview.waitFor({ state: "hidden" });
  await settleResize(750);
  expect(await viewport.evaluate((node) => node.scrollTop)).toBe(-120);
});

test("returning from Design keeps the reading line through a reflow and a rewind", async () => {
  const thread = await lane.session.createThread("browser-hidden-rewind");
  const tag = lane.core.model.script("reading", () => ({
    text: "First paragraph.\n\nReading here.\n\n" + "Last paragraph.\n\n".repeat(4),
  }));
  for (let i = 0; i < 10; i++) await lane.ask(thread, `${tag} Question ${i}`, 30_000);
  const tab = await browser.open(lane, thread);
  await using cleanup = new AsyncDisposableStack();
  cleanup.defer(() => tab.close());
  const other = await browser.open(lane, thread);
  cleanup.defer(() => other.close());
  const { page } = tab;
  await page.addInitScript(() => {
    Object.defineProperty(navigator, "userAgent", { value: "iPhone" });
  });
  await page.reload();
  const viewport = page.locator("[data-timeline-viewport][data-bottom-origin]");
  await viewport.getByText("Reading here.", { exact: true }).last().waitFor();
  await viewport.evaluate((element) => {
    element.dispatchEvent(new WheelEvent("wheel", { deltaY: -700, bubbles: true }));
    element.scrollTop = element.clientHeight - element.scrollHeight + 20;
  });
  await page.getByRole("button", { name: "Scroll to end" }).waitFor();
  const back = async () => {
    await page.getByRole("link", { name: "Back to chat" }).click();
    await viewport.waitFor();
  };
  const growRow = (index: number) =>
    viewport
      .locator("[data-turn-id]")
      .nth(index)
      .evaluate((node) => {
        node.closest<HTMLElement>("[data-index]")!.style.paddingBottom = "80px";
      });
  const firstTop = () =>
    viewport
      .locator("[data-turn-id]")
      .first()
      .evaluate((node) => node.getBoundingClientRect().top);
  const nearTop = await firstTop();
  await openDesign(page);
  await growRow(2);
  await back();
  expect(Math.abs((await firstTop()) - nearTop)).toBeLessThanOrEqual(1);
  const paragraph = viewport
    .locator("[data-turn-id]")
    .nth(3)
    .getByText("Reading here.", { exact: true });
  await paragraph.evaluate(scrollToBlock);
  await page.getByRole("button", { name: "Scroll to end" }).waitFor();
  const original = await paragraph.evaluateHandle((node) => node);
  const top = () => original.evaluate((node) => node.getBoundingClientRect().top);
  const before = await top();
  const checkLocation = async () => {
    expect(await original.evaluate((node) => node.isConnected)).toBe(true);
    expect(Math.abs((await top()) - before)).toBeLessThanOrEqual(1);
  };
  const canvasHeight = () =>
    viewport
      .locator("[data-timeline-canvas]")
      .evaluate((node) => (node as HTMLElement).style.height);
  const waitForResize = (height: string) =>
    page.waitForFunction(
      (old) => document.querySelector<HTMLElement>("[data-timeline-canvas]")?.style.height !== old,
      height,
    );
  await openDesign(page);
  await original.evaluate(moveReadingBlock);
  await back();
  await checkLocation();

  // Move the extra space from row 2 across the reading line in one observer batch.
  const row = await original.evaluateHandle((node) => node.closest<HTMLElement>("[data-index]")!);
  const transform = await row.evaluate((node) => {
    const above = node.previousElementSibling as HTMLElement;
    const below = node.nextElementSibling as HTMLElement;
    below.style.paddingBottom = above.style.paddingBottom;
    above.style.paddingBottom = "";
    return node.style.transform;
  });
  await page.waitForFunction(({ row, transform }) => row.style.transform !== transform, {
    row,
    transform,
  });
  await checkLocation();

  const previous = await viewport
    .locator("[data-turn-id]")
    .first()
    .evaluateHandle((node) => node.closest<HTMLElement>("[data-index]")!);
  for (const size of [5000, 0]) {
    const height = await canvasHeight();
    await previous.evaluate((node, px) => {
      node.style.paddingBottom = px + "px";
    }, size);
    await waitForResize(height);
    await checkLocation();
  }
  await openDesign(page);
  await growRow(0);
  await back();
  await checkLocation();
  const height = await canvasHeight();
  await openDesign(page);
  await other.page
    .locator('[aria-label="Rewind to this turn"]')
    .nth(-4)
    .evaluate((node) => (node as HTMLElement).click());
  await other.page.getByRole("button", { name: "Rewind", exact: true }).click();
  await waitForResize(height);
  await page.setViewportSize({ width: 1280, height: 1000 });
  await back();
  await checkLocation();

  const afterRewind = await canvasHeight();
  await openDesign(page);
  await lane.ask(thread, `${tag} Another question`, 30_000);
  await waitForResize(afterRewind);
  await page.setViewportSize({ width: 1280, height: 900 });
  await back();
  await checkLocation();
});

test("opening Foundations keeps other specimens unmounted but their editors available offline", async () => {
  const page = await browser.newGuestPage();
  await using cleanup = new AsyncDisposableStack();
  cleanup.defer(() => page.close());
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  const manifest = await Bun.file(`${browser.webRoot}/.vite/manifest.json`).json();
  const previews = ["rich-math", "rich-diagram"].map(
    (name) => `/${manifest[`src/components/${name}.tsx`].file}`,
  );
  const requested = new Set<string>();
  page.on("request", (request) => requested.add(new URL(request.url()).pathname));
  await page.goto(`${lane.core.layout.nativeUrl}/design-system`);
  await page.locator("#foundations").waitFor();
  // Chromium can still fetch worker scripts while the page is offline.
  await page.context().route("**/*", (route) => route.abort("internetdisconnected"));
  await page.context().setOffline(true);
  expect(await page.locator("main .ds-section").count()).toBe(1);
  expect(await page.locator("main [contenteditable=true], main .monaco-editor").count()).toBe(0);
  expect(previews.filter((path) => requested.has(path))).toEqual([]);
  await page.getByRole("link", { name: "Controls", exact: true }).click();
  await page.locator("#controls").waitFor();
  await page.getByRole("link", { name: "Composer", exact: true }).click();
  await page.locator("#composer [contenteditable=true]").first().waitFor();
  await page.getByRole("link", { name: "Attachments", exact: true }).click();
  await page.getByLabel("Example YAML editor", { exact: true }).focus();
  await page.keyboard.press("ControlOrMeta+a");
  await page.keyboard.insertText("invalid: [}");
  await page.locator("#attachments .monaco-editor .squiggly-error").first().waitFor();
  expect(await page.locator("main .ds-section").count()).toBe(1);
  expect(errors).toEqual([]);
});

test("gallery samples survive idle time and leaving a focused editor", async () => {
  const page = await browser.newGuestPage();
  await using cleanup = new AsyncDisposableStack();
  cleanup.defer(() => page.close());
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.clock.install();
  await page.goto(`${lane.core.layout.nativeUrl}/design-system#content`);
  const activity = page.getByRole("button", { name: "env | sort", exact: true }).first();
  await activity.waitFor();
  await page.clock.fastForward(6 * 60_000);
  await activity.click();
  await page.getByText("SETTING_23=value-23").waitFor();
  await page.getByRole("link", { name: "Attachments", exact: true }).click();
  await page.getByText("Search latency investigation", { exact: true }).first().waitFor();
  const editor = page.getByLabel("Example YAML editor", { exact: true });
  // Leave while Monaco still has a pending highlight for the newly focused editor.
  await editor.evaluate((element) => {
    (element as HTMLElement).focus();
    document.querySelector<HTMLAnchorElement>('nav a[href$="#foundations"]')!.click();
  });
  await page.getByRole("main", { name: "Foundations" }).locator("#foundations").waitFor();
  expect(errors).toEqual([]);
});

test("a scroll back through a long thread", async () => {
  const id = "browser-scroll-back";
  const report = reportTo([]);
  const thread = await lane.session.createThread(id);
  const tag = lane.core.model.script("first", () => ({ text: "The first answer." }));
  await lane.ask(thread, `${tag} The first question.`, 30_000);
  const template = await Template.record(lane.core, () => seedTurn(lane, thread));
  await lane.stop(report);
  await template.extend(thread, 300);
  await lane.start(report);
  const { findings } = await lane.observe({
    id,
    payloadBytes: 0,
    action: async (found) => {
      const tab = await browser.open(lane, thread);
      await tab.shows("An old answer.", 20_000);
      await tab.page.mouse.move(640, 400);
      const reached = await poll(async () => {
        await tab.page.mouse.wheel(0, -5_000);
        return (await tab.text()).includes("The first question.");
      }, 60_000);
      if (!reached) found("LOSS", "the page never shows the first question");
      await measure(id, tab, found);
      await tab.close();
      return true;
    },
  });
  check(id, findings);
});
