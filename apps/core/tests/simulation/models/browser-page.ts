import { IDBKeyRange } from "fake-indexeddb";
import { running } from "../engine/globals";
import type { Generation } from "../engine/simulation";
import type { PageHttp } from "./browser-http";
import { ORIGIN } from "./web-server";

class PageDocument extends EventTarget {
  visibilityState: "visible" | "hidden" = "visible";
}

/** What the browser tells one page about its window and about the network of the device. */
export class BrowserPage {
  /** Its user has closed it, and it does the last that it can. */
  isLeaving = false;
  readonly document = new PageDocument();
  readonly window = new EventTarget();
  onLine = true;
  http: PageHttp | undefined;

  get isHidden(): boolean {
    return this.document.visibilityState === "hidden";
  }

  hide(): void {
    this.document.visibilityState = "hidden";
    this.document.dispatchEvent(new Event("visibilitychange"));
  }

  show(): void {
    this.document.visibilityState = "visible";
    this.document.dispatchEvent(new Event("visibilitychange"));
    this.window.dispatchEvent(new Event("focus"));
  }

  loseNetwork(): void {
    this.onLine = false;
    this.window.dispatchEvent(new Event("offline"));
  }

  findNetwork(): void {
    this.onLine = true;
    this.window.dispatchEvent(new Event("online"));
  }

  /** The user closes or reloads the page. A page that crashes hears nothing. */
  leave(): void {
    this.isLeaving = true;
    this.window.dispatchEvent(new Event("pagehide"));
    if (!this.isHidden) this.hide();
  }
}

const pages = new WeakMap<Generation, BrowserPage>();

export function pageOf(generation: Generation): BrowserPage {
  const page = pages.get(generation) ?? new BrowserPage();
  pages.set(generation, page);
  return page;
}

/** Production reads these globals in a page. Everything else, such as Core, goes on without them. */
export function installPageGlobals(tabs: ReadonlySet<string>): Disposable {
  const current = (): BrowserPage | undefined => {
    const generation = running.getStore();
    return generation && tabs.has(generation.process) ? pageOf(generation) : undefined;
  };
  const names = ["navigator", "fetch", "XMLHttpRequest", "location"];
  const before = names.map((name) => [
    name,
    Object.getOwnPropertyDescriptor(globalThis, name),
    Reflect.get(globalThis, name) as unknown,
  ]) as ReadonlyArray<readonly [string, PropertyDescriptor | undefined, unknown]>;
  const host = Object.fromEntries(before.map(([name, , value]) => [name, value]));
  const define = (name: string, get: () => unknown): void => {
    Object.defineProperty(globalThis, name, { configurable: true, get });
  };
  define("document", () => current()?.document);
  define("window", () => current()?.window);
  define("IDBKeyRange", () => (current() ? IDBKeyRange : undefined));
  define("navigator", () => {
    const page = current();
    return page ? { onLine: page.onLine } : host.navigator;
  });
  // A client of its own can call the functions with which a page asks Core.
  const http = () => pages.get(running.getStore()!)?.http;
  define("location", () => (http() ? new URL(ORIGIN) : host.location));
  define("fetch", () => http()?.fetch ?? host.fetch);
  define("XMLHttpRequest", () => http()?.XMLHttpRequest ?? host.XMLHttpRequest);
  return {
    [Symbol.dispose]() {
      Reflect.deleteProperty(globalThis, "document");
      Reflect.deleteProperty(globalThis, "window");
      Reflect.deleteProperty(globalThis, "IDBKeyRange");
      for (const [name, descriptor] of before) {
        Reflect.deleteProperty(globalThis, name);
        if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      }
    },
  };
}
