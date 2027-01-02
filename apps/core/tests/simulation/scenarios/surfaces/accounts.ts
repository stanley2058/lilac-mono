import type { Domain } from "../../engine/decisions";
import type { Simulation } from "../../engine/simulation";
import { USER, type SimulatedChat } from "../../models/chat";
import type { IdentityProvider } from "../../models/identity-provider";
import { GUEST, OWNER } from "../../native-production";

const CHANGES = 3;
const GAPS: Domain = [1_500, 300, 6_000, 40_000];
const PEOPLE: Domain = [OWNER, GUEST];
/** The owner is also the one who writes in the chat. */
const OWN: Readonly<Record<string, string>> = { [OWNER]: USER, [GUEST]: GUEST };
/** An account with which nobody writes. */
export const SECOND = "second";

/** Which accounts of Discord the people of the native surface have with the provider, and have had. */
export class Accounts {
  /** What each change left to its user, by the names of the accounts. */
  readonly #history: Array<{
    readonly user: string;
    readonly accounts: readonly string[];
    readonly at: number;
  }> = [];
  readonly #choices: Domain;

  constructor(
    private readonly simulation: Simulation,
    private readonly chat: SimulatedChat,
    private readonly provider: IdentityProvider,
    private readonly input: { readonly links: string; readonly hasGuest: boolean },
  ) {
    this.#choices = ["nothing", "their own", "another one", "both"];
  }

  begin(): void {
    const { links } = this.input;
    if (links !== "nobody") this.#link(OWNER, [OWN[OWNER]!]);
    if (links === "both") this.#link(GUEST, [OWN[GUEST]!]);
    if (links === "changes") this.#schedule(1);
  }

  #schedule(index: number): void {
    const { simulation, input } = this;
    if (index > CHANGES) return;
    simulation.schedule({
      id: `somebody changes their accounts for the ${index}. time`,
      at: simulation.now + Number(simulation.choose(`link:gap-${index}`, GAPS)),
      owner: undefined,
      run: () => {
        const user = input.hasGuest
          ? String(simulation.choose(`account:who-${index}`, PEOPLE))
          : OWNER;
        const choice = simulation.choose(`account:change-${index}`, this.#choices);
        this.#link(user, this.#accountsIn(user, String(choice)));
        this.#schedule(index + 1);
      },
    });
  }

  #accountsIn(user: string, choice: string): readonly string[] {
    switch (choice) {
      case "nothing":
        return [];
      case "their own":
        return [OWN[user]!];
      case "another one":
        return [SECOND];
      default:
        return [SECOND, OWN[user]!];
    }
  }

  #link(user: string, accounts: readonly string[]): void {
    const { simulation, chat, provider } = this;
    provider.link(
      user,
      accounts.map((name) => chat.server.idOf(name)),
    );
    this.#history.push({ user, accounts, at: simulation.now });
    simulation.note(`${user} has linked ${accounts.join(" and ") || "no account"}`);
  }

  /** Whether the provider has not told Core of the accounts of the user. */
  hasFailedSince(user: string, from: number): boolean {
    return this.provider.lookups.some(
      (lookup) => lookup.user === user && lookup.at >= from && lookup.accounts === undefined,
    );
  }

  /** What the user has had at any moment of this time, one entry for each state. */
  between(user: string, from: number, to: number): readonly (readonly string[])[] {
    const own = this.#history.filter((entry) => entry.user === user && entry.at <= to);
    const states = own
      .filter((_, index) => (own[index + 1]?.at ?? Number.POSITIVE_INFINITY) >= from)
      .map(({ accounts }) => accounts);
    return own[0] && own[0].at <= from ? states : [[], ...states];
  }
}
