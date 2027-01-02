import type { NativeInput } from "@stanley2058/lilac-client-protocol";
import { running } from "../../engine/globals";
import { SimulatedProcess } from "../../engine/process";
import type { Generation, Simulation } from "../../engine/simulation";
import { CookieJar } from "../../models/browser-http";
import { BrowserLocks } from "../../models/browser-locks";
import { installPageGlobals, pageOf } from "../../models/browser-page";
import { BrowserProfile } from "../../models/browser-storage";
import { accessTokenOf } from "../../models/identity-provider";
import {
  bootIndependent,
  bootTab,
  ClientSession,
  followAbortListeners,
} from "../../models/native-client";
import { GUEST, OWNER, type PendingEntry, type SubmitOutcome } from "../../native-production";
import type { Scene } from "../client/scene";

const TABS = ["tab-1", "tab-2"];
/** oRPC lets this escape when a call ends after its connection. A browser logs it and goes on. */
const CLOSED_SOCKET = "Cannot send message, WebSocket is not open.";

/** Two tabs of one browser profile and a client of its own, and one more that only looks at the end. */
export class People {
  readonly profile: BrowserProfile;
  readonly all: readonly SimulatedProcess[];
  readonly cold: SimulatedProcess;
  readonly #locks: BrowserLocks;
  readonly #cookies: CookieJar;
  readonly #locations: ReadonlyMap<string, { threadId: string | undefined }>;
  readonly #globals = installPageGlobals(new Set(TABS));
  readonly #listeners: Disposable;

  constructor(
    private readonly scene: Scene,
    simulation: Simulation,
    options: {
      readonly threadId: string;
      readonly caches: boolean;
      /** Whether the client of its own belongs to the guest. */
      readonly hasGuest: boolean;
    },
  ) {
    this.profile = new BrowserProfile(simulation, "none");
    this.#locks = new BrowserLocks(simulation);
    this.#cookies = new CookieJar(() => simulation.wallNow);
    this.#locations = new Map(
      [...TABS, "other", "cold"].map((name) => [name, { threadId: options.threadId }]),
    );
    this.#listeners = followAbortListeners((error) => {
      if (error instanceof Error && error.message === CLOSED_SOCKET)
        return simulation.note("a call ends after its connection");
      simulation.rejected("an abort listener", error);
    });
    this.all = [
      ...TABS.map(
        (name) => new SimulatedProcess(simulation, name, (generation) => this.#openTab(generation)),
      ),
      this.#independent("other", options.caches, options.hasGuest ? GUEST : OWNER),
    ];
    this.cold = this.#independent("cold", false, OWNER);
  }

  /** What a client opens when it starts again. */
  address(name: string, threadId: string): void {
    this.#locations.get(name)!.threadId = threadId;
  }

  #open(generation: Generation, user = OWNER): ClientSession {
    const name = generation.process;
    const { native, web } = this.scene;
    const session = new ClientSession(generation, name, this.#locations.get(name)!, native, user);
    this.scene.add(session);
    pageOf(generation).onLine = !web.isUnplugged(name);
    return session;
  }

  #openTab(generation: Generation): void {
    const { record } = this.scene;
    const options = {
      profile: this.profile,
      cookies: this.#cookies,
      locks: this.#locks,
      maxThreads: 24,
      events: {
        sends: ({ text, commandId }: PendingEntry, mode: NativeInput["mode"]) =>
          void record.sends(text, commandId, mode),
        tries: (input: NativeInput) => record.tries(input),
        hears: (commandId: string, outcome: SubmitOutcome["kind"]) =>
          record.hears(commandId, outcome),
        // Nobody sends a file here.
        uploads() {},
      },
    };
    running.run(generation, () => bootTab(this.scene, this.#open(generation), options));
  }

  #independent(name: string, caches: boolean, user: string): SimulatedProcess {
    const headers = { authorization: `Bearer ${accessTokenOf(user)}` };
    const credentials = user === OWNER ? {} : { credentials: { headers, take() {} } };
    return new SimulatedProcess(this.scene.simulation, name, (generation) =>
      running.run(generation, () =>
        bootIndependent(this.scene, this.#open(generation, user), { caches, ...credentials }),
      ),
    );
  }

  close(): void {
    this.#listeners[Symbol.dispose]();
    this.#globals[Symbol.dispose]();
    this.profile.close();
  }
}
