import type { APIUser, RESTPostAPIChannelMessageJSONBody } from "discord.js";
import { member } from "../../../helpers/discord-payloads";
import type { DiscordServer, GatewayEvent } from "./server";
import { hiddenAnswer } from "./payloads";
import { refusal, UNKNOWN_MESSAGE, type Reply } from "./replies";

/** Discord no longer accepts an answer to an interaction after this. */
const INTERACTION_MS = 3_000;
const Type = { command: 2, component: 3, form: 5 } as const;
const Response = { reply: 4, deferReply: 5, deferUpdate: 6, update: 7, form: 9 } as const;

/** What a user does with a message of the bot: a button, a command from its menu, or a form that they send. */
export type Act =
  | { readonly press: string }
  | { readonly command: string }
  | { readonly form: string; readonly field: string; readonly text: string };

type Interaction = {
  readonly at: number;
  readonly channelId: string;
  readonly messageId: string | undefined;
  isAnswered: boolean;
  /** What only its user sees. */
  notice: string | undefined;
  form: Form | undefined;
};

/** A form that Discord shows to the user who pressed a button. */
export type Form = { readonly id: string; readonly field: string };

type Callback = { readonly type: number; readonly data?: Record<string, unknown> };

/** Finds the only field of a form, wherever a layout has put it. */
function fieldOf(component: unknown): string | undefined {
  if (typeof component !== "object" || component === null) return undefined;
  if (Array.isArray(component)) return component.map(fieldOf).find((id) => id !== undefined);
  const id: unknown = Reflect.get(component, "custom_id");
  if (typeof id === "string") return id;
  return fieldOf(Reflect.get(component, "component") ?? Reflect.get(component, "components"));
}

/** What users do with the messages of the bot, and how the bot may answer: once, and within three seconds. */
export class DiscordInteractions {
  readonly #all = new Map<string, Interaction>();

  constructor(
    private readonly server: DiscordServer,
    private readonly host: {
      /** Makes the ID of something new. */
      readonly name: (name: string) => string;
      readonly account: (user: string) => APIUser;
      readonly tell: (event: GatewayEvent) => void;
    },
  ) {}

  /** What the user of an interaction has got. */
  get(name: string): Pick<Interaction, "isAnswered" | "notice" | "form"> {
    return this.#all.get(this.server.idOf(name))!;
  }

  send(name: string, user: string, messageName: string, act: Act): void {
    const { server } = this;
    const message =
      server.get(messageName) ??
      server.simulation.defect(`A user cannot use the unknown ${messageName}`);
    const { payload } = message;
    const command = {
      id: server.applicationId,
      type: 3,
      name: "command" in act ? act.command : undefined,
      target_id: message.id,
      resolved: { messages: { [message.id]: payload } },
    };
    const what = ((): object => {
      if ("command" in act) return { type: Type.command, data: command };
      if ("press" in act) {
        const data = { component_type: 2, custom_id: act.press };
        return { type: Type.component, data, message: payload };
      }
      const field = { type: 4, id: 2, custom_id: act.field, value: act.text };
      const data = { custom_id: act.form, components: [{ type: 18, id: 1, component: field }] };
      return { type: Type.form, data, message: payload };
    })();
    this.#tell({ name, user, channelId: payload.channel_id, messageId: message.id, what });
  }

  /** A user types a command such as `/lilac divider`. */
  type(name: string, user: string, channel: string, command: string, subcommand: string): void {
    const { applicationId } = this.server;
    const options = [{ type: 1, name: subcommand, options: [] }];
    this.#tell({
      name,
      user,
      channelId: this.server.idOf(channel),
      messageId: undefined,
      what: {
        type: Type.command,
        data: { id: applicationId, type: 1, name: command, options },
      },
    });
  }

  #tell(input: {
    readonly name: string;
    readonly user: string;
    readonly channelId: string;
    readonly messageId: string | undefined;
    readonly what: object;
  }): void {
    const { server } = this;
    const { name, channelId, messageId, what } = input;
    const account = this.host.account(input.user);
    const id = this.host.name(name);
    this.#all.set(id, {
      at: server.simulation.now,
      channelId,
      messageId,
      isAnswered: false,
      notice: undefined,
      form: undefined,
    });
    this.host.tell({
      name: `interaction(${name})`,
      type: "INTERACTION_CREATE",
      data: {
        id,
        application_id: server.applicationId,
        token: `interaction-${id}`,
        version: 1,
        channel_id: channelId,
        channel: server.channels.get(channelId),
        locale: "en-US",
        entitlements: [],
        authorizing_integration_owners: {},
        attachment_size_limit: 10 * 1024 * 1024,
        app_permissions: "8",
        ...(server.direct
          ? { user: account }
          : { guild_id: server.guildId, member: { ...member(account), permissions: "8" } }),
        ...what,
      },
    });
  }

  /** The message that an answer of the bot changes, if it changes one. */
  changedBy(id: string, body: unknown): string | undefined {
    const { messageId } = this.#all.get(id) ?? {};
    if (!messageId || (body as Callback).type !== Response.update) return undefined;
    return this.server.named(messageId);
  }

  /** The bot answers. An update changes the message that the button is on. */
  answer(id: string, body: unknown): Reply {
    const { type, data = {} } = body as Callback;
    const interaction = this.#all.get(id);
    if (!interaction || this.server.simulation.now - interaction.at > INTERACTION_MS) {
      return refusal(404, 10_062, "Unknown interaction");
    }
    if (interaction.isAnswered) {
      return refusal(400, 40_060, "Interaction has already been acknowledged.");
    }
    const done: Reply = { status: 204 };
    switch (type) {
      case Response.reply:
        interaction.notice = String(data.content ?? "");
        break;
      case Response.deferReply:
      case Response.deferUpdate:
        break;
      case Response.update: {
        const { status } = this.server.edit(
          interaction.messageId!,
          data as Partial<RESTPostAPIChannelMessageJSONBody>,
        );
        if (status !== 200) return UNKNOWN_MESSAGE;
        break;
      }
      case Response.form:
        interaction.form = { id: String(data.custom_id), field: fieldOf(data.components) ?? "" };
        break;
      default:
        return this.server.simulation.defect(`Discord has no interaction response ${type} here`);
    }
    interaction.isAnswered = true;
    return done;
  }

  /** The bot replaces its answer to an interaction, which only the one who asked can see. */
  editAnswer(token: string, { content = "" }: { readonly content?: string }): Reply {
    const id = token.slice("interaction-".length);
    const interaction = this.#all.get(id);
    if (!interaction) return refusal(404, 10_015, "Unknown Webhook");
    interaction.notice = content;
    const { bot, simulation } = this.server;
    const at = new Date(simulation.wallNow).toISOString();
    return {
      status: 200,
      body: hiddenAnswer({ id, channelId: interaction.channelId, bot, content, at }),
    };
  }
}
