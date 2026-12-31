import type { Domain } from "../../engine/decisions";
import type { Generation } from "../../engine/simulation";
import { GATEWAY_URL } from "./rest";
import type { DiscordServer, GatewayEvent } from "./server";

const HEARTBEAT_MS = 41_250;
/** Discord ends a connection without heartbeats, and forgets a session that nobody resumes. */
const SILENCE_MS = 2 * HEARTBEAT_MS;
const RESUMABLE_MS = 3 * 60_000;
const ABNORMAL_CLOSURE = 1006;
const OPEN = 1;
const CLOSED = 3;
const Op = {
  dispatch: 0,
  heartbeat: 1,
  identify: 2,
  presence: 3,
  resume: 6,
  reconnect: 7,
  invalidSession: 9,
  hello: 10,
  acknowledged: 11,
} as const;

/**
 * What can happen to an event, apart from a delay: it comes twice, or Discord ends the connection just before
 * it. A client that resumes the session still gets the event. "forgotten" ends the session too, and what
 * happens until the client has a new one is lost to it.
 */
const FATES: Domain = ["once", "twice", "dropped", "reconnect", "forgotten"];

type Frame = {
  readonly op: number;
  readonly d: { readonly session_id?: string; readonly seq?: number } | number | null;
};
type Packet = GatewayEvent & { readonly sequence: number; received: boolean };

/** The events that one client has asked for. It outlives a connection. */
type Session = {
  readonly id: string;
  readonly generation: Generation;
  packets: Packet[];
  sequence: number;
  socket: Socket | undefined;
  detachedAt: number;
};

/** The client's end of a connection, with what @discordjs/ws uses of a WebSocket. */
class Socket {
  binaryType = "arraybuffer";
  readyState = 0;
  onopen: (() => void) | null = null;
  onmessage: ((event: { readonly data: string }) => void) | null = null;
  onclose: ((event: { readonly code: number }) => void) | null = null;
  onerror: ((event: { readonly error: Error }) => void) | null = null;
  /** The server's end. */
  isAttached = true;
  heardAt: number;

  constructor(
    private readonly gateway: DiscordGateway,
    readonly generation: Generation,
    readonly link: string,
    now: number,
  ) {
    this.heardAt = now;
  }

  send(data: string): void {
    const frame = JSON.parse(data) as Frame;
    const name = Object.entries(Op).find(([, op]) => op === frame.op)?.[0] ?? `op ${frame.op}`;
    this.generation.deliver(this.link, ">", name, () => this.gateway.receive(this, frame));
  }

  close(code: number): void {
    this.readyState = 2;
    this.generation.hangUp(
      this.link,
      () => this.gateway.detach(this, code),
      () => this.#closed(code),
    );
  }

  #closed(code: number): void {
    this.readyState = CLOSED;
    this.onclose?.({ code });
  }

  /** Discord sends something. It never arrives when the connection ends first. */
  carry(name: string, frame: object, arrived: () => void = () => {}): void {
    if (!this.isAttached || !this.generation.alive) return;
    this.generation.deliver(this.link, "<", name, () => {
      if (this.readyState > OPEN) return;
      if (this.readyState < OPEN) {
        this.readyState = OPEN;
        this.onopen?.();
      }
      arrived();
      this.onmessage?.({ data: JSON.stringify({ s: null, t: null, ...frame }) });
    });
  }

  /** Discord or the network ends the connection. */
  break(): void {
    if (!this.isAttached) return;
    this.isAttached = false;
    if (!this.generation.alive) return;
    this.generation.deliver(this.link, "<", "end", () => {
      if (this.readyState < 2) this.#closed(ABNORMAL_CLOSURE);
    });
  }

  refuse(): void {
    this.isAttached = false;
    this.generation.deliver(this.link, "<", "refusal", () => {
      const error = Object.assign(new Error("Failed to connect"), { code: "ECONNREFUSED" });
      this.onerror?.({ error });
      this.#closed(ABNORMAL_CLOSURE);
    });
  }
}

/**
 * The gateway of Discord: it tells every session in order what happens, and again when a client resumes.
 *
 * It tells of direct messages too, and first of their channels. The real one does neither for a client that does
 * not ask for the intent DIRECT_MESSAGES, which Lilac does not, and discord.js drops messages of a channel that it
 * does not know. The router has rules for direct messages all the same, and only this reaches them.
 */
export class DiscordGateway {
  readonly #sessions: Session[] = [];
  /** By the name of a message, the lives of Core that Discord told of it. */
  readonly #told = new Map<string, Generation>();
  readonly #identified = new Set<Generation>();
  /** The messages that a session had not delivered when it ended. */
  readonly #undelivered = new Set<string>();
  #connections = 0;

  constructor(private readonly server: DiscordServer) {
    server.onEvent((event) => {
      for (const session of this.#sessions)
        if (session.generation.alive) this.#tell(session, event);
    });
  }

  /** The life of Core that has heard of a message. Without one, no Core can know of it. */
  toldOf(message: string): Generation | undefined {
    return this.#told.get(message);
  }

  /** Whether this Core hears of what happens now. */
  isHeardBy(generation: Generation): boolean {
    return this.#sessions.some(
      ({ generation: owner, socket }) => owner === generation && socket !== undefined,
    );
  }

  /**
   * Whether this Core has a session, connected or to be resumed, so that it will hear of what happens now. "lost"
   * means that it had one.
   */
  sessionOf(generation: Generation): "none" | "open" | "lost" {
    const own = this.#sessions.filter((session) => session.generation === generation);
    if (own.some((session) => this.#isResumable(session))) return "open";
    return this.#identified.has(generation) ? "lost" : "none";
  }

  /** The messages that are still on their way to this Core. */
  onTheWayTo(generation: Generation): readonly string[] {
    return this.#sessions
      .filter((session) => session.generation === generation && this.#isResumable(session))
      .flatMap(({ packets }) => packets)
      .flatMap(({ brings, received }) => (brings && !received ? [brings] : []));
  }

  connect(generation: Generation, url: string): object {
    if (!url.startsWith(GATEWAY_URL)) return generation.unsupported(`a WebSocket to ${url}`);
    const { simulation } = this.server;
    this.#connections += 1;
    const link = `gateway/${this.#connections}`;
    const socket = new Socket(this, generation, link, simulation.now);
    if (simulation.choose(`net:${generation.id}>${link}`, ["ok", "refused"]) === "refused") {
      socket.refuse();
      return socket;
    }
    generation.deliver(link, ">", "connect", () => {
      socket.heardAt = simulation.now;
      socket.carry("hello", { op: Op.hello, d: { heartbeat_interval: HEARTBEAT_MS } });
    });
    return socket;
  }

  receive(socket: Socket, frame: Frame): void {
    if (!socket.isAttached || !socket.generation.alive) return;
    socket.heardAt = this.server.simulation.now;
    const data = typeof frame.d === "object" ? frame.d : null;
    switch (frame.op) {
      case Op.heartbeat: {
        const session = this.#sessions.find((candidate) => candidate.socket === socket);
        const heard = Number(frame.d ?? 0);
        if (session) session.packets = session.packets.filter(({ sequence }) => sequence > heard);
        socket.carry("acknowledged", { op: Op.acknowledged, d: null });
        return;
      }
      case Op.identify:
        this.#identify(socket);
        return;
      case Op.resume:
        this.#resume(socket, data?.session_id ?? "", data?.seq ?? 0);
        return;
      case Op.presence:
        return;
      default:
        socket.generation.unsupported(`the gateway operation ${frame.op}`);
    }
  }

  /** The client has closed the connection. One that means to come back uses another code than these. */
  detach(socket: Socket, code: number): void {
    socket.isAttached = false;
    const at = this.#sessions.findIndex((session) => session.socket === socket);
    if (at < 0) return;
    if (code === 1000 || code === 1001) this.#forget(this.#sessions[at]!);
    else this.#release(this.#sessions[at]!);
  }

  /** Whether the session that would have told a Core of the message has ended before. */
  hasLost(message: string): boolean {
    const isOver = this.#sessions.some(
      (session) =>
        !this.#isResumable(session) &&
        session.packets.some(({ brings, received }) => brings === message && !received),
    );
    return isOver || this.#undelivered.has(message);
  }

  #forget(session: Session): void {
    this.#sessions.splice(this.#sessions.indexOf(session), 1);
    for (const { brings, received } of session.packets)
      if (brings && !received) this.#undelivered.add(brings);
  }

  #release(session: Session): void {
    session.socket = undefined;
    session.detachedAt = this.server.simulation.now;
  }

  #isResumable({ socket, detachedAt }: Session): boolean {
    return socket !== undefined || this.server.simulation.now - detachedAt < RESUMABLE_MS;
  }

  #identify(socket: Socket): void {
    const { server } = this;
    const { generation } = socket;
    const session: Session = {
      id: `session-${socket.link}`,
      generation,
      packets: [],
      sequence: 0,
      socket,
      detachedAt: 0,
    };
    this.#sessions.push(session);
    this.#identified.add(generation);
    generation.onEnd(() => {
      const at = this.#sessions.indexOf(session);
      if (at >= 0) this.#sessions.splice(at, 1);
    });
    const guilds = server.direct ? [] : [{ id: server.guildId, unavailable: true }];
    const ready = {
      v: 10,
      user: server.bot,
      guilds,
      session_id: session.id,
      resume_gateway_url: GATEWAY_URL,
      shard: [0, 1],
      application: { id: server.applicationId, flags: 0 },
    };
    this.#send(session, this.#packet(session, { name: "ready", type: "READY", data: ready }));
    const events = server.direct
      ? [...server.channels.values()].map((data) => ({
          name: server.named(data.id),
          type: "CHANNEL_CREATE",
          data,
        }))
      : [{ name: "guild", type: "GUILD_CREATE", data: server.guild() }];
    for (const event of events) this.#send(session, this.#packet(session, event));
  }

  #resume(socket: Socket, id: string, from: number): void {
    const session = this.#sessions.find((candidate) => candidate.id === id);
    if (!session || !this.#isResumable(session)) {
      socket.carry("invalid session", { op: Op.invalidSession, d: false });
      return;
    }
    session.socket = socket;
    for (const packet of session.packets) {
      if (packet.sequence > from) this.#send(session, packet);
    }
    this.#send(session, this.#packet(session, { name: "resumed", type: "RESUMED", data: null }));
  }

  #packet(session: Session, event: GatewayEvent): Packet {
    session.sequence += 1;
    const packet = { ...event, sequence: session.sequence, received: false };
    session.packets.push(packet);
    return packet;
  }

  #send({ generation, socket }: Session, packet: Packet): void {
    const { name, type, sequence, data, brings } = packet;
    socket?.carry(name, { op: Op.dispatch, t: type, s: sequence, d: data }, () => {
      packet.received = true;
      if (brings) this.#told.set(brings, generation);
    });
  }

  #tell(session: Session, event: GatewayEvent): void {
    const { simulation } = this.server;
    const { generation, socket } = session;
    if (!this.#isResumable(session)) return;
    if (!socket) {
      this.#packet(session, event);
      return;
    }
    if (simulation.now - socket.heardAt > SILENCE_MS) {
      this.#release(session);
      socket.break();
      this.#packet(session, event);
      return;
    }
    const key = simulation.uniqueId(`gateway:${generation.id}<${event.name}`);
    const fate = simulation.choose(key, FATES);
    if (fate !== "once") this.server.unsteadyAt = simulation.now;
    if (fate === "forgotten") {
      this.#forget(session);
      simulation.note(`Discord forgets the session of ${generation.id} before ${event.name}`);
      socket.break();
      return;
    }
    const packet = this.#packet(session, event);
    if (fate === "dropped" || fate === "reconnect") {
      this.#release(session);
      if (fate === "dropped") socket.break();
      else socket.carry("reconnect", { op: Op.reconnect, d: null });
      return;
    }
    this.#send(session, packet);
    if (fate === "twice") this.#send(session, packet);
  }
}
