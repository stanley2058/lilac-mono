import type { RESTPostAPIChannelMessageJSONBody } from "discord.js";
import type { Domain } from "../../engine/decisions";
import type { Generation } from "../../engine/simulation";
import { botReacts, reactedWith } from "./bot-reactions";
import type { NetworkRequest, NetworkResponse } from "./host-modules";
import {
  refusal,
  UNKNOWN_CHANNEL,
  UNKNOWN_MESSAGE,
  type Attachment,
  type DiscordServer,
  type Reply,
} from "./server";

const API = /^https:\/\/discord\.com\/api\/v10(\/[^?]*)(?:\?(.*))?$/u;
export const GATEWAY_URL = "wss://gateway.discord.gg";
const RETRY_AFTER_S = 2;
const VERBS: Readonly<Record<string, string>> = {
  GET: "read",
  POST: "create",
  PATCH: "edit",
  PUT: "set",
  DELETE: "delete",
};

/**
 * What can happen to one request. discord.js repeats it after everything but an answer. "500-done" and
 * "reply-lost" have had their effect.
 */
const FATES: Domain = ["ok", "429", "refused", "reply-lost", "500", "500-done"];
/** From now on, Discord answers every request with an error for so many ms. */
const OUTAGE_FATES: Domain = [...(FATES as ["ok"]), "down-30000", "down-150000"];
/**
 * discord.js gives up after three retries. A steady Discord takes and answers the same request at once when it has
 * failed this often, whatever the network does.
 */
const STEADY_FAILURES = 2;
/** What an agent sends with a tool. It fails more often than other requests, because few cases have one. */
const OF_TOOL = /"content":"(?:changed )?note /u;

type Call = {
  readonly method: string;
  readonly parts: readonly string[];
  readonly query: URLSearchParams;
  readonly body: unknown;
  readonly files: readonly Attachment[];
};

function lostConnection(): Error {
  return Object.assign(new Error("The socket connection was closed unexpectedly"), {
    code: "ECONNRESET",
  });
}

function responseOf({ status, body }: Reply, headers: Record<string, string>): NetworkResponse {
  // The client must not share objects with the server.
  const text = body === undefined ? "" : JSON.stringify(body);
  return {
    status,
    statusText: String(status),
    ok: status < 400,
    headers: new Headers({
      ...(text ? { "Content-Type": "application/json" } : {}),
      ...headers,
    }),
    bodyUsed: false,
    body: null,
    json: async () => JSON.parse(text) as unknown,
    text: async () => text,
    arrayBuffer: async () => new TextEncoder().encode(text).buffer,
  };
}

function readBody(body: unknown): Pick<Call, "body" | "files"> {
  if (typeof body === "string") return { body: JSON.parse(body), files: [] };
  if (!(body instanceof FormData)) return { body: undefined, files: [] };
  const files = ([...body.values()] as ReadonlyArray<string | File>).flatMap((value) =>
    typeof value === "string"
      ? []
      : [
          {
            name: value.name,
            size: value.size,
            url: `https://cdn.discordapp.com/attachments/${value.name}`,
          },
        ],
  );
  const json = body.get("payload_json");
  return { body: typeof json === "string" ? JSON.parse(json) : undefined, files };
}

/** The REST API of Discord. Requests are independent of each other, each on a connection of its own. */
export class DiscordRest {
  readonly #fates: Domain;
  /** How often in a row the same request has failed. */
  readonly #failures = new Map<string, number>();
  /** The messages with a text that is older than one they had, because a delayed edit came after a later one. */
  readonly outdated = new Set<string>();
  /** The messages that are as they were before the latest change that Core wanted. */
  readonly unchanged = new Set<string>();
  /** The messages that Core has deleted, by their names. */
  readonly deleted: string[] = [];
  /** The life of Core that wrote a message, by the name of the message. */
  readonly writers = new Map<string, Generation>();
  /** By message, the number of the latest edit that it has had. */
  readonly #edits = new Map<string, number>();
  /** The numbers of the edits that Core has not heard of. Its client sends the same one again when it gives up. */
  readonly #unheard = new Map<string, number>();
  #requests = 0;
  #downUntil = 0;
  /** Until when Discord has failed requests. */
  troubledUntil = Number.NEGATIVE_INFINITY;

  /** Told when Core begins to read a single message. */
  onAsk = (_channel: string, _message: string): void => {};

  constructor(
    private readonly server: DiscordServer,
    /** Whether requests can fail for good, or only for as long as discord.js repeats them. */
    private readonly outages: boolean,
  ) {
    this.#fates = outages ? OUTAGE_FATES : FATES;
  }

  request(generation: Generation, url: string, options: NetworkRequest): Promise<NetworkResponse> {
    const [, path, query] = API.exec(url) ?? [];
    if (path === undefined) return generation.unsupported(`a request to ${url}`);
    const call: Call = {
      method: options.method ?? "GET",
      parts: path.split("/").filter(Boolean),
      query: new URLSearchParams(query),
      ...readBody(options.body),
    };
    const [root, channel = "", , message] = call.parts;
    if (call.method === "GET" && root === "channels" && message)
      this.onAsk(this.server.named(channel), this.server.named(message));
    this.#requests += 1;
    const content = JSON.stringify([call.method, call.parts, call.body]);
    const number = this.#unheard.get(content) ?? this.#requests;
    this.#unheard.set(content, number);
    const { simulation } = this.server;
    const subject = `${generation.id}>discord/${this.#label(call)}`;
    const link = simulation.uniqueId(subject).slice(generation.id.length + 1);
    const attempts = this.#failures.get(subject) ?? 0;
    const isCertain = !this.outages && attempts >= STEADY_FAILURES;
    const kind = OF_TOOL.test(content) ? "post" : "net";
    const fate = isCertain
      ? "ok"
      : String(simulation.choose(`${kind}:${generation.id}>${link}`, this.#fates));
    if (fate === "ok") this.#failures.delete(subject);
    else this.#failures.set(subject, attempts + 1);
    if (fate !== "ok") {
      this.server.unsteadyAt = simulation.now;
      this.troubledUntil = Math.max(this.troubledUntil, simulation.now);
    }

    const changed = this.#changedBy(call);
    if (changed) this.unchanged.add(changed);
    const response = Promise.withResolvers<NetworkResponse>();
    let open = true;
    const settle = (how: () => void): void => {
      if (!open) return;
      open = false;
      how();
    };
    options.signal?.addEventListener(
      "abort",
      () => {
        if (open) this.#failures.set(subject, attempts + 1);
        settle(() => response.reject(new DOMException("The operation was aborted.", "AbortError")));
      },
      { once: true },
    );
    const carry = (direction: ">" | "<", what: string, receive: () => void): void => {
      if (!isCertain) return generation.deliver(link, direction, what, receive);
      simulation.schedule({
        id: `${generation.id}${direction}${link}.${what} arrives`,
        at: simulation.now,
        owner: direction === ">" ? undefined : generation,
        run: receive,
      });
    };
    const answer = (how: () => void): void => {
      if (!generation.alive) return;
      carry("<", "response", () => {
        if (open) settle(how);
      });
    };
    const lose = (): void => answer(() => response.reject(lostConnection()));
    const isEdit = call.method === "PATCH" && call.parts[0] === "channels";
    if (fate === "refused") {
      lose();
      return response.promise;
    }
    carry(">", "request", () => {
      const unsent = `unsent:${generation.id}>${link}`;
      if (!generation.alive && simulation.choose(unsent, ["sent", "unsent"]) === "unsent") {
        simulation.note(`${generation.id}>${link} was never sent`);
        return;
      }
      const reply = this.#serve(generation, call, fate);
      if (changed && reply.status < 300) this.unchanged.delete(changed);
      if (isEdit && reply.status === 200) this.#noteEdit(call, number);
      simulation.note(`${generation.id}>${link} = ${reply.status}`);
      if (fate === "reply-lost") return lose();
      const headers: Record<string, string> =
        reply.status === 429 ? { "Retry-After": String(RETRY_AFTER_S) } : {};
      answer(() => {
        const { id } = (reply.body ?? {}) as { readonly id?: string };
        // One that Core only reads can be of an attempt that it has given up.
        if (id && call.method !== "GET") this.server.confirm(id);
        this.#unheard.delete(content);
        response.resolve(responseOf(reply, headers));
      });
    });
    return response.promise;
  }

  #changedBy({ method, parts, body }: Call): string | undefined {
    const isOfMessage = parts[0] === "channels" && parts[2] === "messages" && parts.length === 4;
    if (isOfMessage && (method === "PATCH" || method === "DELETE"))
      return this.server.named(parts[3]!);
    return parts[0] === "interactions"
      ? this.server.interactions.changedBy(parts[1]!, body)
      : undefined;
  }

  #noteEdit({ parts, body }: Call, number: number): void {
    const message = this.server.named(parts[3]!);
    // Core also takes the buttons away alone, and leaves the text as it is.
    const { embeds, content } = body as { readonly embeds?: unknown; readonly content?: unknown };
    if (embeds === undefined && content === undefined) return;
    if (number < (this.#edits.get(message) ?? 0)) {
      this.outdated.add(message);
      return;
    }
    this.outdated.delete(message);
    this.#edits.set(message, number);
  }

  #serve(generation: Generation, call: Call, fate: string): Reply {
    const { simulation } = this.server;
    if (fate.startsWith("down-")) this.#downUntil = simulation.now + Number(fate.slice(5));
    this.troubledUntil = Math.max(this.troubledUntil, this.#downUntil);
    if (fate === "500" || simulation.now < this.#downUntil) {
      return refusal(503, 0, "Service unavailable");
    }
    if (fate === "429") {
      return {
        status: 429,
        body: { message: "You are being rate limited.", retry_after: RETRY_AFTER_S, global: false },
      };
    }
    const reply = this.#route(generation, call);
    const { id } = (reply.body ?? {}) as { readonly id?: string };
    if (call.method === "POST" && id) {
      const message = this.server.named(id);
      if (!this.writers.has(message)) this.writers.set(message, generation);
    }
    return fate === "500-done" ? refusal(500, 0, "Internal Server Error") : reply;
  }

  /** Names a request without its IDs, for decisions that must outlive a change of them. */
  #label({ method, parts }: Call): string {
    const [root, id, what, message] = parts;
    const verb = VERBS[method] ?? method;
    if (root === "interactions") return "answer-interaction";
    if (root === "webhooks") return `${verb}-interaction-reply`;
    if (root !== "channels") return `${verb}-${what ?? id}`;
    const channel = this.server.named(id!);
    if (what === undefined) return `${verb}(${channel})`;
    if (what !== "messages") return `${what}(${channel})`;
    if (parts[4] === "reactions") return `${verb}-reaction(${this.server.named(message!)})`;
    if (message !== undefined) return `${verb}(${this.server.named(message)})`;
    return `${method === "GET" ? "list" : verb}(${channel})`;
  }

  #route(generation: Generation, call: Call): Reply {
    const { server } = this;
    const { body, files, method, parts, query } = call;
    const pattern = parts.map((part) => (/^\d+$/u.test(part) ? ":id" : part)).join("/");
    const [, id = "", , message = ""] = parts;
    switch (`${method} ${pattern}`) {
      case "GET gateway/bot":
        return {
          status: 200,
          body: {
            url: GATEWAY_URL,
            shards: 1,
            session_start_limit: {
              total: 1000,
              remaining: 1000,
              reset_after: 0,
              max_concurrency: 1,
            },
          },
        };
      case "GET applications/@me":
        return { status: 200, body: this.#application() };
      case "GET users/@me/guilds":
        return { status: 200, body: server.direct ? [] : [this.#guild()] };
      case "GET guilds/:id":
        return { status: 200, body: server.guild() };
      case "GET guilds/:id/members/:id": {
        const found = server.memberOf(message);
        return found ? { status: 200, body: found } : refusal(404, 10_007, "Unknown Member");
      }
      case "PUT applications/:id/commands":
      case "PUT applications/:id/guilds/:id/commands":
        return { status: 200, body: this.#commands(body as object[]) };
      case "GET channels/:id": {
        const channel = server.channels.get(id);
        return channel ? { status: 200, body: channel } : UNKNOWN_CHANNEL;
      }
      case "POST channels/:id/typing":
        return server.channels.has(id) ? { status: 204 } : UNKNOWN_CHANNEL;
      case "GET channels/:id/messages": {
        const limit = query.get("limit");
        return server.page(id, {
          ...(limit === null ? {} : { limit: Number(limit) }),
          before: query.get("before") ?? undefined,
          after: query.get("after") ?? undefined,
          around: query.get("around") ?? undefined,
        });
      }
      case "POST channels/:id/messages":
        return server.create(id, body as RESTPostAPIChannelMessageJSONBody, files);
      case "GET channels/:id/messages/:id": {
        const found = server.find(message);
        return found ? { status: 200, body: found.payload } : UNKNOWN_MESSAGE;
      }
      case "PATCH channels/:id/messages/:id":
        return server.edit(message, body as Partial<RESTPostAPIChannelMessageJSONBody>, files);
      case "DELETE channels/:id/messages/:id": {
        const reply = server.delete(message);
        if (reply.status < 300) this.deleted.push(server.named(message));
        return reply;
      }
    }
    if (parts[4] === "reactions") {
      const emoji = decodeURIComponent(parts[5]!);
      return method === "GET"
        ? reactedWith(server, message, emoji)
        : botReacts(server, message, emoji, method === "PUT");
    }
    if (method === "POST" && parts[0] === "interactions")
      return server.interactions.answer(id, body);
    if (method === "PATCH" && parts[0] === "webhooks" && parts[4] === "%40original")
      return server.interactions.editAnswer(parts[2]!, body as { readonly content?: string });
    return generation.unsupported(`${method} ${pattern} of Discord`);
  }

  #guild(): object {
    const { id, name } = this.server.guild();
    return { id, name, icon: null, banner: null, owner: false, permissions: "8", features: [] };
  }

  #application(): object {
    return {
      id: this.server.applicationId,
      name: "lilac",
      icon: null,
      description: "",
      bot_public: true,
      bot_require_code_grant: false,
      verify_key: "simulated",
      flags: 0,
      team: null,
      summary: "",
    };
  }

  #commands(commands: readonly object[]): readonly object[] {
    const { applicationId } = this.server;
    return commands.map((command, index) => ({
      id: String(BigInt(applicationId) + BigInt(index + 1)),
      application_id: applicationId,
      version: applicationId,
      default_member_permissions: null,
      ...command,
    }));
  }
}
