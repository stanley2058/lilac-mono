import type { RedisReply } from "./redis-commands";

export type RedisCommand = readonly [name: string, ...args: string[]];
export type RedisAnswer = { readonly value: RedisReply } | { readonly error: Error };
export type RedisAnswers = (answers: readonly RedisAnswer[]) => void;
/** One connection as the server sees it. */
export type RedisConnection = { readonly name: string };
/** All connections of one instance of a client. */
export type RedisLink = {
  readonly isAlive: () => boolean;
  /** Whether the network to Redis is gone. */
  readonly isCutOff: () => boolean;
  /** Ends them. The client can connect again after this time. */
  readonly cut: (ms: number) => void;
};

/** What a simulated client talks to: this model, or real Redis when the two are compared. */
export interface RedisServer {
  /** Commands that arrive together run as one transaction. Without any answer, Redis has refused all of them. */
  receive(
    connection: RedisConnection,
    commands: readonly RedisCommand[],
    answer: RedisAnswers,
  ): void;
  closed(connection: RedisConnection): void;
  attach?(link: RedisLink): void;
  /** Counts the restarts. What an ended client sent before the last one never arrives. */
  readonly restarts?: number;
  /** Ends the case, because the scenario needs something that is not modelled. */
  unsupported(what: string): never;
}
