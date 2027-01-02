import type { Domain } from "../../engine/decisions";
import { RELAY } from "../../models/chat";
import { instruction } from "../../models/language-model";
import type { PlannedCall } from "../../models/tools/plan";
import type { CoreState } from "../core/state";

/** Above the messages that users write themselves. */
const FIRST = 101;
/** `formatDiscordRelayText` in discord-relay.ts */
const SOURCE_LINE = /^<@\d+>\n-# ↪ Sent from Lilac web for <@(\d+)>\n/u;
const TOOLS: Domain = [0, 1, 2];

/** A message that an agent wants to post in a channel of Discord. */
export type Relay = {
  readonly name: string;
  readonly channel: string;
  readonly mode: "auto" | "steer";
  readonly text: string;
  /** The call of the tool. */
  readonly call: string;
  readonly askedAt: number;
  /** Once it is in the chat: for which account it says to be. */
  posted: { readonly id: string; readonly account: string } | undefined;
};

/** Names each message that goes from one surface to the other, and finds it again in the chat. */
export class Relays {
  readonly all: Relay[] = [];

  constructor(private readonly state: CoreState) {
    const { chat, simulation } = state;
    chat.server.nameRelay = (content, channel) => {
      const relay = this.all.find(({ text }) => content.split("\n").at(-1) === text);
      if (!relay) return undefined;
      if (relay.posted)
        simulation.violation({
          invariant: "relay-comes-once",
          operation: relay.mode,
          detail: `${relay.name} of ${relay.call} is in the chat twice`,
        });
      if (channel !== relay.channel)
        simulation.violation({
          invariant: "relay-comes-where-it-is-sent",
          operation: relay.mode,
          detail: `${relay.name} of ${relay.call} is in ${channel}`,
        });
      return this.#post(relay, content);
    };
  }

  #post(relay: Relay, content: string): string {
    const { chat, simulation, messages, core } = this.state;
    const { name, channel } = relay;
    const id = name.slice(channel.length + 1);
    const account = chat.named(SOURCE_LINE.exec(content)?.[1] ?? "nobody");
    relay.posted = { id, account };
    messages.set(FIRST + this.all.indexOf(relay), {
      name,
      channel,
      id,
      addressed: true,
      interrupts: false,
      writtenAt: simulation.now,
      sentAt: simulation.wallNow,
      replyTo: undefined,
      user: RELAY,
      core,
    });
    simulation.note(`${RELAY} ${name} comes for ${account}`);
    return id;
  }

  send(call: string, channel: string, mode: Relay["mode"], under?: string): PlannedCall {
    const { chat, simulation } = this.state;
    const name = `${channel}/message-${FIRST + this.all.length}`;
    const text = instruction(name, Number(simulation.choose(`tools:${name}`, TOOLS)));
    this.all.push({
      name,
      channel,
      mode,
      text,
      call,
      askedAt: simulation.now,
      posted: undefined,
    });
    const ref = ["discord", chat.server.idOf(channel), ...(under ? [chat.server.idOf(under)] : [])];
    return {
      toolName: "orchestrate",
      input: { action: "send", ref: ref.join(":"), message: text, mode },
    };
  }

  of(call: string): Relay | undefined {
    return this.all.find((relay) => relay.call === call);
  }
}
