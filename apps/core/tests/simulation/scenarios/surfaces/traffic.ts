import path from "node:path";
import type { CorePreparedRequestEnvelope } from "@stanley2058/lilac-request-delivery";
import type { Simulation } from "../../engine/simulation";
import { REQUEST_DB } from "../../models/core";
import type { SimulatedModel } from "../../models/language-model";
import { StoredRows } from "../../models/sqlite-rows";
import { CoreState, type Row } from "../core/state";
import { NativeState } from "../native/state";

/** As superjson writes it. */
type StoredEnvelope = { readonly json: Pick<CorePreparedRequestEnvelope, "headers"> };

/** The items of a growing list that belong to one surface. */
function partOf<T>(all: readonly T[], isOwn: (item: T) => boolean): () => readonly T[] {
  const own: T[] = [];
  let seen = 0;
  return () => {
    for (; seen < all.length; seen += 1) if (isOwn(all[seen]!)) own.push(all[seen]!);
    return own;
  };
}

/** Tells what one Core does for each of its surfaces, so that the checks of a surface see nothing of the other one. */
export class Traffic {
  readonly #records: StoredRows;
  readonly #native = new Map<string, boolean>();

  constructor(
    private readonly simulation: Simulation,
    directory: string,
  ) {
    this.#records = new StoredRows(
      simulation,
      path.join(directory, REQUEST_DB),
      "agent_run_wal_events",
    );
  }

  /** Has to be asked while Core still has the whole request. */
  isNative(deliveryId: string): boolean {
    const known = this.#native.get(deliveryId);
    if (known !== undefined) return known;
    const [stored] = this.#records.read<{ envelope: string | null }>(
      "SELECT envelope_json AS envelope FROM request_delivery_records WHERE request_delivery_id = ?",
      deliveryId,
    );
    if (!stored?.envelope) return this.simulation.defect(`${deliveryId} was accepted unseen`);
    const { headers } = (JSON.parse(stored.envelope) as StoredEnvelope).json;
    const isNative = headers.request_client === "native";
    this.#native.set(deliveryId, isNative);
    return isNative;
  }

  /** The model as far as it works for one surface. */
  modelFor(surface: "discord" | "native", model: SimulatedModel): SimulatedModel {
    const isOwn = ({ deliveryId }: { readonly deliveryId: string }): boolean =>
      this.isNative(deliveryId) === (surface === "native");
    return Object.create(model, {
      calls: { get: partOf(model.calls, isOwn) },
      exchanges: { get: partOf(model.exchanges, isOwn) },
      tools: { get: partOf(model.tools, isOwn) },
    }) as SimulatedModel;
  }

  close(): void {
    this.#records.close();
  }
}

/** What a case knows of Discord and of its requests. */
export class ChatState extends CoreState {
  #seen: readonly Row[] = [];
  #own: readonly Row[] = [];

  constructor(
    private readonly traffic: Traffic,
    ...input: ConstructorParameters<typeof CoreState>
  ) {
    super(...input);
  }

  /** Rows that nobody has changed are the same array. */
  override rows(): readonly Row[] {
    const rows = super.rows();
    if (rows === this.#seen) return this.#own;
    this.#seen = rows;
    this.#own = rows.filter(({ id }) => !this.traffic.isNative(id));
    return this.#own;
  }
}

/** What a case knows of the native surface and of its requests. */
export class WebState extends NativeState {
  constructor(
    private readonly traffic: Traffic,
    chat: ChatState,
    ...input: ConstructorParameters<typeof NativeState>
  ) {
    super(...input);
    const { logs, stopping, stopped, cutOff, hung, unhealthy, interrupted } = chat;
    // Both look at the same lives of one Core.
    Object.assign(this, { logs, stopping, stopped, cutOff, hung, unhealthy, interrupted });
    Object.defineProperties(this, {
      core: { get: () => chat.core },
      live: { get: () => chat.live },
      troubledUntil: { get: () => chat.troubledUntil },
    });
  }

  protected override owns(deliveryId: string): boolean {
    return this.traffic.isNative(deliveryId);
  }
}
