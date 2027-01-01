import type { NativeInput } from "@stanley2058/lilac-client-protocol";
import { Database } from "bun:sqlite";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { running } from "../../engine/globals";
import { SimulatedProcess } from "../../engine/process";
import type { Parameters, Scenario, World } from "../../engine/run-case";
import type { Generation } from "../../engine/simulation";
import { HANG_MS, SimulatedBlobs } from "../../models/blob-store";
import { BrowserChannel } from "../../models/browser-channel";
import { BrowserLocks } from "../../models/browser-locks";
import { CookieJar } from "../../models/browser-http";
import { installPageGlobals, pageOf } from "../../models/browser-page";
import { BrowserProfile, type StorageFaults } from "../../models/browser-storage";
import {
  bootDevice,
  bootIndependent,
  bootTab,
  ClientSession,
  followAbortListeners,
} from "../../models/native-client";
import { openAuthority, sessionAuthority } from "../../models/core-authority";
import { accessTokenOf } from "../../models/identity-provider";
import { bootCore, nativeConfig } from "../../models/native-core";
import { fileName } from "../../models/native-files";
import { AuthoritativeHistory } from "../../models/native-history";
import { DeliveryLedger } from "../../models/native-ledger";
import { followCredentials } from "../../models/native-sign-in";
import { hasUnreadOutput } from "../../models/native-output";
import { SimulatedRedis } from "../../models/redis";
import { StoredRows, watchDatabase } from "../../models/sqlite-rows";
import { SimulatedWebServer, SOCKET_BUFFER } from "../../models/web-server";
import {
  DATABASES,
  loadNativeProduction,
  GUEST,
  OWNER,
  seedNativeDatabase,
  type NativeProduction,
  type PendingEntry,
  type SubmitOutcome,
} from "../../native-production";
import type { Production } from "../../production";
import type { UploadReference } from "../../web-production";
import { ViewChecks } from "./checks";
import { Closing } from "./closing";
import { DAMAGES, damageCache } from "./damage";
import { MessageFate } from "./fate";
import { FileChecks } from "./files";
import { PageChecks } from "./pages";
import { Returning } from "./returning";
import { Scene } from "./scene";
import { Sharing } from "./sharing";
import { SignOuts } from "./sign-out";
import { Workload } from "./workload";

const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;
const TABS = ["tab-1", "tab-2"];
/** Less than one large part of a conversation. */
const TIGHT_BUFFER = 6 * 1024;
/** A case without an end goes on with its last part after this time. */
const STUCK_MS = 5 * MINUTE_MS;

/** oRPC lets this escape when a call ends after its connection. A browser logs it and goes on. */
const CLOSED_SOCKET = "Cannot send message, WebSocket is not open.";

const loaded = new Map<string, Promise<NativeProduction>>();
function nativeProduction(production: Production): Promise<NativeProduction> {
  const native = loaded.get(production.root) ?? loadNativeProduction(production);
  loaded.set(production.root, native);
  return native;
}

const STORAGE_FAULTS: Readonly<Record<string, StorageFaults>> = {
  reliable: "none",
  closing: "closing",
  failing: "all",
};

const SIMPLEST: Parameters = {
  retained: 24,
  other: "cached",
  redis: "blips",
  cache: "valid",
  answers: "short",
  absence: "none",
  retention: "off",
  storage: "reliable",
  sockets: "roomy",
  files: "none",
  auth: "open",
  people: "one",
};

/**
 * Two tabs of one browser profile and a client of its own, on production's native surface. The agent is a
 * model that streams through production's output. See `models/native-core.ts` for what else stands in.
 */
export const client: Scenario = {
  name: "client",
  share: 4,
  limits: { events: 40_000, eventsPerInstant: 8_000, virtualMs: 30 * DAY_MS },
  recoveryMs: 15 * MINUTE_MS,
  rates: {
    crash: [0, 0, 0.001, 0.004],
    cut: [0, 0, 0, 0.002],
    pause: [0, 0, 0.001],
    stall: [0, 0, 0.001],
    net: [0, 0, 0.005, 0.03],
    send: [0, 0.02, 0.2],
    reply: [0, 0.02, 0.2],
    lost: [0.3],
    late: [0, 0, 0.02],
    order: [0, 0.1],
    unsent: [0, 0.5],
    disk: [0, 0.1, 0.5],
    file: [0, 0, 0.05],
    blob: [0, 0, 0, 0.1],
    cpu: [0, 0, 0, 0.05],
    handoff: [0, 0.3],
    publish: [0, 0, 0.1],
    chunks: [0.6],
    text: [0, 0.3],
    retry: [0, 0.15],
    gap: [0.4, 0.8],
    tool: [0, 0.4],
    end: [0, 0.2],
    wait: [0.3, 0.7],
    who: [0.5, 0.7],
    what: [0.7, 0.9],
    target: [0.4],
    thread: [0.6],
    return: [0.5],
    absence: [0.5],
    awake: [0.7],
    damage: [0.75],
    storage: [0.02, 0.2],
    room: [0.3],
    deletion: [0.5],
    release: [0, 0.5],
    typing: [0.3, 0.7],
    again: [0, 0.5],
    body: [0.1, 0.4],
    files: [0.4],
    patience: [0.2, 0.6],
    notice: [0, 0.4],
    session: [0.4],
    provider: [0, 0, 0.05, 0.2],
    hesitation: [0.3],
    role: [0.4],
  },
  parameters(random) {
    const pick = <T>(...values: readonly T[]): T => values[Math.floor(random() * values.length)]!;
    const absence = pick("none", "none", "none", "none", "days");
    return {
      turns: pick(3, 0, 1, 4, 8, 13),
      actions: pick(3, 5, 8, 12),
      retained: pick(24, 24, 1, 2),
      other: pick("cached", "uncached"),
      redis: pick("blips", "blips", "outages"),
      cache: pick("valid", "valid", "valid", "valid", "damaged"),
      answers: pick("short", "short", "short", "short", "short", "long"),
      absence,
      retention: absence === "days" ? pick("off", "week") : "off",
      storage: pick("reliable", "reliable", "closing", "failing"),
      sockets: pick("roomy", "roomy", "roomy", "tight"),
      files: pick("none", "none", "some"),
      auth: pick("open", "open", "sessions"),
      people: pick("one", "one", "one", "two"),
    };
  },
  exhaustive: [{ ...SIMPLEST, turns: 1, actions: 1 }],
  simpler: (parameters) => [
    ...Object.entries(SIMPLEST)
      .filter(([name, value]) => parameters[name] !== value)
      .map(([name, value]) => ({ ...parameters, [name]: value })),
    ...[0, 1, 3, 4, 8]
      .filter((turns) => turns < Number(parameters.turns))
      .map((turns) => ({ ...parameters, turns })),
    ...(Number(parameters.actions) > 1
      ? [{ ...parameters, actions: Number(parameters.actions) - 1 }]
      : []),
  ],
  async create({ simulation, production, parameters, directory }): Promise<World> {
    const native = await nativeProduction(production);
    const retentionMs = parameters.retention === "week" ? 7 * DAY_MS : undefined;
    const hasGuest = parameters.people === "two";
    const seed = await seedNativeDatabase(production, native, [Number(parameters.turns), 2, 6], {
      retentionMs,
      hasGuest,
    });
    for (const [name, content] of seed.files) await writeFile(path.join(directory, name), content);
    const reader = new Database(path.join(directory, DATABASES.native), { readonly: true });
    const history = new AuthoritativeHistory(reader, [...seed.threads]);
    history.observe();
    watchDatabase(simulation, reader);
    const web = new SimulatedWebServer(
      simulation,
      parameters.sockets === "tight" ? TIGHT_BUFFER : SOCKET_BUFFER,
    );
    const redis = new SimulatedRedis(simulation);
    const ledger = new DeliveryLedger();
    const blobs = SimulatedBlobs.inMemory(simulation);
    const profile = new BrowserProfile(simulation, STORAGE_FAULTS[String(parameters.storage)]);
    const locks = new BrowserLocks(simulation);
    const scene = new Scene(simulation, native, history, ledger, web, retentionMs);
    const isReliable = parameters.storage !== "failing";
    const transcriptFile = path.join(directory, DATABASES.transcripts);
    const transcripts = new StoredRows(simulation, transcriptFile, "request_transcripts");
    if (parameters.files === "some") {
      scene.files = new FileChecks(scene, isReliable, blobs, transcripts);
      history.hasFiles = true;
    }
    const databaseFile = path.join(directory, DATABASES.native);
    if (parameters.auth === "sessions") scene.signOuts = new SignOuts(scene, profile, databaseFile);
    if (hasGuest) scene.sharing = new Sharing(scene, GUEST, databaseFile);
    const { signOuts, sharing } = scene;
    const jars = {
      browser: signOuts?.add("browser", true) ?? new CookieJar(() => simulation.wallNow),
      other: signOuts?.add("other", true),
      cold: signOuts?.add("cold", false),
    };
    const channel = signOuts && new BrowserChannel(simulation);
    const credentials = followCredentials(native.signIn);
    const damaged = parameters.cache === "damaged";
    const locations = new Map(
      ["tab-1", "tab-2", "other", "cold", GUEST].map((name) => [
        name,
        { threadId: seed.threads[0] as string | undefined },
      ]),
    );
    const globals = installPageGlobals(new Set(TABS));
    const listeners = followAbortListeners((error) => {
      if (error instanceof Error && error.message === CLOSED_SOCKET)
        return simulation.note("a call ends after its connection");
      simulation.rejected("an abort listener", error);
    });

    const core: SimulatedProcess = new SimulatedProcess(simulation, "core", (generation) =>
      bootCore(
        {
          simulation,
          process: () => core,
          production,
          native,
          config: nativeConfig(native, signOuts ? "clerk" : "local"),
          authority: signOuts
            ? sessionAuthority(production, native.signIn, signOuts.provider)
            : openAuthority(production, OWNER),
          directory,
          redis,
          resend: parameters.redis === "outages" || "always",
          web,
          ledger,
          blobs,
          maintainsFiles: scene.files !== undefined,
          answers: parameters.answers === "long" ? "long" : "short",
        },
        generation,
      ),
    );
    blobs.onHang = (generation) => generation.after("restart", HANG_MS, () => core.restart());
    const clientInput = { simulation, native, web };
    const openSession = (generation: Generation): ClientSession => {
      const name = generation.process;
      const user = name === GUEST ? GUEST : OWNER;
      const session = new ClientSession(generation, name, locations.get(name)!, native, user);
      scene.add(session);
      pageOf(generation).onLine = !web.isUnplugged(name);
      return session;
    };
    const tabs = TABS.map(
      (name) =>
        new SimulatedProcess(simulation, name, (generation) => {
          const options = {
            profile,
            cookies: jars.browser,
            channel,
            locks,
            maxThreads: Number(parameters.retained),
            events: {
              sends: ({ text, commandId, submission }: PendingEntry, mode: NativeInput["mode"]) =>
                void scene.record.sends(text, commandId, mode, {
                  files: submission.attachments.map(fileName),
                }),
              tries: (input: NativeInput) => scene.record.tries(input),
              hears: (commandId: string, outcome: SubmitOutcome["kind"]) =>
                scene.record.hears(commandId, outcome),
              uploads: (threadId: string, reference: UploadReference) =>
                scene.files?.shows(threadId, reference),
            },
          };
          const boot = () =>
            running.run(generation, () => {
              const session = openSession(generation);
              const signIn = signOuts && {
                provider: signOuts.provider,
                browser: "browser",
                user: OWNER,
                reload: () => workload.reload(session),
                stuck: () => {
                  signOuts.stuck(session);
                  workload.reload(session);
                },
                signsOut: () => signOuts.begins(generation, ["browser"]),
                signedOut: () => signOuts.signedOut(session),
              };
              bootTab(clientInput, session, { ...options, signIn });
            });
          if (!damaged || name !== "tab-1" || generation.number !== 2) return boot();
          const damage = String(simulation.choose(`damage:${name}`, DAMAGES));
          generation.note(`finds a damaged cache: ${damage}`);
          scene.suffix = ` after a damaged cache (${damage})`;
          void running.run(generation, async () => {
            await damageCache(profile.forTab(generation, "none"), damage);
            boot();
          });
        }),
    );
    const independent = (name: "other" | "cold", caches: boolean) => {
      const process: SimulatedProcess = new SimulatedProcess(simulation, name, (generation) =>
        running.run(generation, () => {
          const session = openSession(generation);
          const cookies = jars[name];
          if (!signOuts || !cookies) return bootIndependent(clientInput, session, { caches });
          const { provider } = signOuts;
          const signIn = { provider, browser: name, user: OWNER, reload: () => process.restart() };
          void bootDevice(clientInput, session, { caches, cookies, signIn });
        }),
      );
      return process;
    };
    const other = independent("other", parameters.other === "cached");
    const cold = independent("cold", false);
    const guest = new SimulatedProcess(simulation, GUEST, (generation) =>
      running.run(generation, () =>
        bootIndependent(clientInput, openSession(generation), {
          caches: parameters.other === "cached",
          credentials: {
            headers: { authorization: `Bearer ${accessTokenOf(GUEST)}` },
            take() {},
          },
        }),
      ),
    );
    const people = hasGuest ? [...tabs, other, guest] : [...tabs, other];
    core.startAfter(0);
    for (const person of people) person.startAfter(50);

    const pages = new PageChecks(scene, profile, isReliable);
    const workload = new Workload(scene, people, {
      actions: Number(parameters.actions),
      absence: parameters.absence === "days",
      drafts: pages.drafts,
      isCutOff: (generation) => profile.isCutOff(generation),
      reloads: damaged ? "tab-1" : undefined,
    });
    simulation.schedule({
      id: "the pages are open",
      at: 1_000,
      owner: undefined,
      run: () => workload.start(),
    });
    const fate = new MessageFate(simulation, history, scene.record, ledger, sharing, (requestId) =>
      hasUnreadOutput(redis, requestId),
    );
    const views = new ViewChecks(scene);
    const returning = new Returning(
      scene,
      () => web.isServing && core.generation!.pausedUntil <= simulation.now,
    );
    const closing = new Closing(scene, {
      core,
      people,
      cold,
      workload,
      ledger,
      fate,
      pages,
      address: (name, threadId) => {
        locations.get(name)!.threadId = threadId;
      },
    });
    let doneAt: number | undefined;

    return {
      processes: [core, ...people, cold],
      get submitted() {
        return workload.done;
      },
      afterFaults: () => closing.begin(),
      check() {
        if (history.observe()) {
          sharing?.observe();
          fate.check();
          signOuts?.observe();
          scene.files?.check();
        }
        fate.checkWaiting();
        signOuts?.check();
        sharing?.check();
        views.check();
        pages.check();
        returning.check();
        closing.advance();
        if (workload.done) doneAt ??= simulation.now;
      },
      outstanding() {
        const waiting = closing.outstanding();
        const isStuck = doneAt !== undefined && simulation.now - doneAt > STUCK_MS;
        return isStuck && !closing.active ? [] : waiting;
      },
      probe: () => closing.probe(),
      close() {
        listeners[Symbol.dispose]();
        globals[Symbol.dispose]();
        credentials[Symbol.dispose]();
        signOuts?.close();
        sharing?.close();
        transcripts.close();
        profile.close();
        reader.close();
      },
    };
  },
};
