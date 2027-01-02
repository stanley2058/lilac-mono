import type { Domain } from "../../engine/decisions";
import { BOT, USER } from "../../models/chat";
import { instruction } from "../../models/language-model";
import type { RunPeople } from "./run-users";
import type { CoreState } from "./state";
import { GUEST } from "./talk";
import type { Users } from "./users";

/** Apart from the messages of the case and of its talk. */
const FIRST_MESSAGE = 61;
/** When a user writes something after a run has begun to wait for a reply. The wait ends after a minute. */
const ANSWERS: Domain = ["never", 2_000, 59_700, 60_000, 60_300];
/** The same for somebody that the run does not wait for, or for the user in another channel. */
const STRANGERS: Domain = ["never", 1_000, 59_900, 60_100];

/** The people of a Discord channel, who answer what a workflow run asks, or write something beside it. */
export class ChannelPeople implements RunPeople {
  #written = FIRST_MESSAGE;

  constructor(
    private readonly state: CoreState,
    private readonly users: Users,
  ) {}

  get asker() {
    const { chat } = this.state;
    return {
      platform: "discord" as const,
      sessionId: chat.withIds("channel-1"),
      userId: chat.server.idOf(USER),
    };
  }

  act(...[what, delay, act]: Parameters<RunPeople["act"]>): void {
    this.users.act(what, delay, act);
  }

  hear(index: number): void {
    const { simulation, parameters } = this.state;
    const answer = simulation.choose(`answer:wait-${index}`, ANSWERS);
    if (answer !== "never") this.#write(`answers wait-${index}`, Number(answer), "channel-1", USER);
    const other = simulation.choose(`stranger:wait-${index}`, STRANGERS);
    if (other === "never") return;
    const place = Number(parameters.channels) > 1 ? ["channel-2", USER] : ["channel-1", GUEST];
    this.#write(`writes beside wait-${index}`, Number(other), place[0]!, place[1]!);
  }

  #write(what: string, delay: number, channel: string, user: string): void {
    const index = this.#written;
    this.#written += 1;
    this.users.act(what, delay, () =>
      this.users.say({
        index,
        channel,
        user,
        text: `@${BOT} ${instruction(`${channel}/message-${index}`, 0)}`,
        addressed: true,
      }),
    );
  }
}
