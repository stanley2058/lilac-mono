import { implement, ORPCError } from "@orpc/server";
import {
  nativeContract,
  type NativeRpcInputs,
  type NativeRpcOutputs,
  type NativeUser,
  type NativeErrorCode,
} from "@stanley2058/lilac-client-protocol";
import type { Result } from "better-result";
import type { NativeAuthenticator, NativePrincipal } from "./auth";

export type NativeServiceError = Error & { code?: string; currentRevision?: string | number };
type ServiceOutput<T> =
  T extends AsyncIterable<infer Event> ? AsyncGenerator<Event, void, void> : T;
type Awaitable<T> = T | Promise<T>;
type ServiceMethod<Input, Output> = (
  principal: NativePrincipal,
  input: Input,
  signal?: AbortSignal,
) => Awaitable<Result<Output, NativeServiceError>>;
export type NativeRpcServices = {
  [Group in Exclude<keyof NativeRpcInputs, "connection">]: {
    [Method in keyof NativeRpcInputs[Group]]: ServiceMethod<
      NativeRpcInputs[Group][Method],
      ServiceOutput<
        Method extends keyof NativeRpcOutputs[Group] ? NativeRpcOutputs[Group][Method] : never
      >
    >;
  };
};
export type NativeRpcContext = {
  principal: NativePrincipal;
  connectionSignal?: AbortSignal;
  request: Request;
  auth: NativeAuthenticator;
  refreshed: () => void;
  loggedOut: () => void;
};

function nativeErrorCode(error: NativeServiceError): NativeErrorCode {
  switch (error.code) {
    case "unauthorized":
    case "expired":
      return "UNAUTHENTICATED";
    case "forbidden":
      return "FORBIDDEN";
    case "not-found":
      return "NOT_FOUND";
    case "conflict":
    case "stale":
      return "CONFLICT";
    case "invalid":
    case "handshake":
      return "INVALID_INPUT";
    default:
      return "NOT_READY";
  }
}

export function nativeRpcFailure(error: NativeServiceError): never {
  const code = nativeErrorCode(error);
  const message =
    code === "NOT_READY" ? "Native service is unavailable" : error.message.slice(0, 4096);
  throw new ORPCError(code, {
    message,
    data: {
      message,
      ...(error.currentRevision !== undefined ? { currentRevision: error.currentRevision } : {}),
    },
  });
}

export function nativeRpcValue<T>(result: Result<T, NativeServiceError>): T {
  if (result.isErr()) {
    return nativeRpcFailure(result.error);
  }
  return result.value;
}

/** Looks the method up on each call, so a service method replaced after the router starts is used. */
function serve<Input, Output>(method: () => ServiceMethod<Input, Output>) {
  return async (call: { context: NativeRpcContext; input: Input; signal?: AbortSignal }) =>
    nativeRpcValue(await method()(call.context.principal, call.input, call.signal));
}

export function createNativeRouter(
  services: NativeRpcServices,
  getViewer: (userId: string) => Result<NativeUser, NativeServiceError>,
) {
  const api = implement(nativeContract).$context<NativeRpcContext>();
  const secured = api.use(({ context, next }) => {
    nativeRpcValue(context.auth.checkSession(context.principal));
    return next();
  });
  return api.router({
    questions: {
      read: secured.questions.read.handler(serve(() => services.questions.read)),
      pending: secured.questions.pending.handler(serve(() => services.questions.pending)),
      dismiss: secured.questions.dismiss.handler(serve(() => services.questions.dismiss)),
    },
    secrets: {
      answer: secured.secrets.answer.handler(serve(() => services.secrets.answer)),
    },
    notifications: {
      presence: secured.notifications.presence.handler(async ({ context, input }) =>
        nativeRpcValue(
          await services.notifications.presence(context.principal, input, context.connectionSignal),
        ),
      ),
      key: secured.notifications.key.handler(serve(() => services.notifications.key)),
      subscribe: secured.notifications.subscribe.handler(
        serve(() => services.notifications.subscribe),
      ),
      unsubscribe: secured.notifications.unsubscribe.handler(
        serve(() => services.notifications.unsubscribe),
      ),
      read: secured.notifications.read.handler(serve(() => services.notifications.read)),
    },
    streams: {
      sync: secured.streams.sync.handler(serve(() => services.streams.sync)),
      watch: secured.streams.watch.handler(serve(() => services.streams.watch)),
      hydrate: secured.streams.hydrate.handler(serve(() => services.streams.hydrate)),
      turnPage: secured.streams.turnPage.handler(serve(() => services.streams.turnPage)),
      activity: secured.streams.activity.handler(serve(() => services.streams.activity)),
    },
    computer: {
      read: secured.computer.read.handler(serve(() => services.computer.read)),
    },
    references: {
      range: secured.references.range.handler(serve(() => services.references.range)),
      resolve: secured.references.resolve.handler(serve(() => services.references.resolve)),
      read: secured.references.read.handler(serve(() => services.references.read)),
    },
    appearance: {
      themes: secured.appearance.themes.handler(serve(() => services.appearance.themes)),
    },
    links: {
      preview: secured.links.preview.handler(serve(() => services.links.preview)),
    },
    connection: {
      reauthenticate: api.connection.reauthenticate.handler(async ({ input, context }) => {
        const headers = new Headers(context.request.headers);
        headers.set("authorization", `Bearer ${input.token}`);
        const request = new Request(context.request.url, { headers });
        const principal = nativeRpcValue(
          await context.auth.reauthenticate(context.principal, request),
        );
        Object.assign(context.principal, principal);
        context.request = request;
        context.refreshed();
        return nativeRpcValue(getViewer(principal.userId));
      }),
      logout: secured.connection.logout.handler(async ({ context }) => {
        nativeRpcValue(await context.auth.logout(context.request));
        context.loggedOut();
        return { ok: true };
      }),
    },
    bootstrap: {
      get: secured.bootstrap.get.handler(serve(() => services.bootstrap.get)),
      watch: secured.bootstrap.watch.handler(serve(() => services.bootstrap.watch)),
    },
    sidebar: {
      preferences: secured.sidebar.preferences.handler(serve(() => services.sidebar.preferences)),
      configure: secured.sidebar.configure.handler(serve(() => services.sidebar.configure)),
      list: secured.sidebar.list.handler(serve(() => services.sidebar.list)),
      move: secured.sidebar.move.handler(serve(() => services.sidebar.move)),
    },
    threads: {
      context: secured.threads.context.handler(serve(() => services.threads.context)),
      outline: secured.threads.outline.handler(serve(() => services.threads.outline)),
      outlinePreviews: secured.threads.outlinePreviews.handler(
        serve(() => services.threads.outlinePreviews),
      ),
      get: secured.threads.get.handler(serve(() => services.threads.get)),
      list: secured.threads.list.handler(serve(() => services.threads.list)),
      create: secured.threads.create.handler(serve(() => services.threads.create)),
      update: secured.threads.update.handler(serve(() => services.threads.update)),
      delete: secured.threads.delete.handler(serve(() => services.threads.delete)),
      sync: secured.threads.sync.handler(serve(() => services.threads.sync)),
      watch: secured.threads.watch.handler(serve(() => services.threads.watch)),
      hydrate: secured.threads.hydrate.handler(serve(() => services.threads.hydrate)),
      turnPage: secured.threads.turnPage.handler(serve(() => services.threads.turnPage)),
      rewind: secured.threads.rewind.handler(serve(() => services.threads.rewind)),
      markRead: secured.threads.markRead.handler(serve(() => services.threads.markRead)),
    },
    participants: {
      list: secured.participants.list.handler(serve(() => services.participants.list)),
      set: secured.participants.set.handler(serve(() => services.participants.set)),
      remove: secured.participants.remove.handler(serve(() => services.participants.remove)),
    },
    profile: {
      get: secured.profile.get.handler(serve(() => services.profile.get)),
      update: secured.profile.update.handler(serve(() => services.profile.update)),
    },
    identity: {
      update: secured.identity.update.handler(serve(() => services.identity.update)),
    },
    users: {
      list: secured.users.list.handler(serve(() => services.users.list)),
      add: secured.users.add.handler(serve(() => services.users.add)),
      setToolMode: secured.users.setToolMode.handler(serve(() => services.users.setToolMode)),
    },
    inputs: {
      submit: secured.inputs.submit.handler(serve(() => services.inputs.submit)),
    },
    runs: {
      cancel: secured.runs.cancel.handler(serve(() => services.runs.cancel)),
      queue: secured.runs.queue.handler(serve(() => services.runs.queue)),
      removeQueued: secured.runs.removeQueued.handler(serve(() => services.runs.removeQueued)),
    },
    catalogs: {
      models: secured.catalogs.models.handler(serve(() => services.catalogs.models)),
      favorites: secured.catalogs.favorites.handler(serve(() => services.catalogs.favorites)),
      favorite: secured.catalogs.favorite.handler(serve(() => services.catalogs.favorite)),
      get: secured.catalogs.get.handler(serve(() => services.catalogs.get)),
    },
    files: {
      tree: secured.files.tree.handler(serve(() => services.files.tree)),
      document: secured.files.document.handler(serve(() => services.files.document)),
      save: secured.files.save.handler(serve(() => services.files.save)),
      resolve: secured.files.resolve.handler(serve(() => services.files.resolve)),
    },
    voice: {
      status: secured.voice.status.handler(serve(() => services.voice.status)),
      cleanup: secured.voice.cleanup.handler(serve(() => services.voice.cleanup)),
    },
    resources: {
      reserve: secured.resources.reserve.handler(serve(() => services.resources.reserve)),
      get: secured.resources.get.handler(serve(() => services.resources.get)),
    },
    config: {
      readDeployment: secured.config.readDeployment.handler(
        serve(() => services.config.readDeployment),
      ),
      setDeployment: secured.config.setDeployment.handler(
        serve(() => services.config.setDeployment),
      ),
      read: secured.config.read.handler(serve(() => services.config.read)),
      save: secured.config.save.handler(serve(() => services.config.save)),
      reloadMcp: secured.config.reloadMcp.handler(serve(() => services.config.reloadMcp)),
      mcpStatus: secured.config.mcpStatus.handler(serve(() => services.config.mcpStatus)),
      authorizeMcp: secured.config.authorizeMcp.handler(serve(() => services.config.authorizeMcp)),
    },
    search: {
      query: secured.search.query.handler(serve(() => services.search.query)),
    },
    subagents: {
      list: secured.subagents.list.handler(serve(() => services.subagents.list)),
      read: secured.subagents.read.handler(serve(() => services.subagents.read)),
    },
    workflows: {
      list: secured.workflows.list.handler(serve(() => services.workflows.list)),
      get: secured.workflows.get.handler(serve(() => services.workflows.get)),
    },
    schedules: {
      list: secured.schedules.list.handler(serve(() => services.schedules.list)),
      get: secured.schedules.get.handler(serve(() => services.schedules.get)),
      update: secured.schedules.update.handler(serve(() => services.schedules.update)),
      run: secured.schedules.run.handler(serve(() => services.schedules.run)),
      delete: secured.schedules.delete.handler(serve(() => services.schedules.delete)),
    },
    external: {
      list: secured.external.list.handler(serve(() => services.external.list)),
      read: secured.external.read.handler(serve(() => services.external.read)),
    },
    actions: {
      invoke: secured.actions.invoke.handler(serve(() => services.actions.invoke)),
    },
    reactions: {
      set: secured.reactions.set.handler(serve(() => services.reactions.set)),
    },
  });
}
