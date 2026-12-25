import { randomUUID } from "node:crypto";
import type { NativeRpcInputs, SecretField } from "@stanley2058/lilac-client-protocol";
import {
  deleteRequestedSecrets,
  saveRequestedSecrets,
  type RequestedValue,
} from "@stanley2058/lilac-execution/requested-secrets";
import { nativeFailure } from "@stanley2058/lilac-native-store/errors";
import type { NativeStore, NativeStoreResult } from "@stanley2058/lilac-native-store/store";
import { QUESTION_INACTIVITY_TIMEOUT_MS } from "@stanley2058/lilac-request-delivery/question-service";
import { Result } from "better-result";
import type { NativeSecretRequestOutcome, NativeSecretRequestPort } from "./tool-port";

function requestedValues(
  fields: readonly SecretField[],
  values: Readonly<Record<string, string>>,
): NativeStoreResult<RequestedValue[]> {
  const requested = fields.flatMap(({ name, secret }) => {
    const value = Object.hasOwn(values, name) ? values[name] : undefined;
    return value === undefined ? [] : [{ name, secret, value }];
  });
  if (requested.length !== fields.length || Object.keys(values).length !== fields.length)
    return Result.err(nativeFailure("invalid", "Fill in every field"));
  // Bash output loses control characters before redaction, so such a value would not be recognized.
  const unusable = fields.find(({ name, secret }) => secret && /\p{Cc}/u.test(values[name] ?? ""));
  if (unusable)
    return Result.err(
      nativeFailure("invalid", `${unusable.label} can't contain tabs or other control characters`),
    );
  return Result.ok(requested);
}

export class NativeSecretRequests {
  private readonly waiting = new Map<string, (outcome: NativeSecretRequestOutcome) => void>();

  constructor(
    private readonly store: NativeStore,
    private readonly dataDir: string,
  ) {}

  readonly request: NativeSecretRequestPort = async ({
    threadId,
    requestId,
    userId,
    content: { label, ...prompt },
    signal,
  }) => {
    const secretRequestId = randomUUID();
    const created = this.store.createSecretRequest(threadId, {
      label,
      secretRequestId,
      requestId,
      respondentId: userId,
      view: { state: "pending", ...prompt },
    });
    if (created.isErr()) return Result.err(created.error);

    const answered = Promise.withResolvers<NativeSecretRequestOutcome>();
    this.waiting.set(secretRequestId, answered.resolve);
    const close = (status: "cancelled" | "expired") => {
      // Settling fails once the thread is gone or rewound. The tool call ends either way.
      this.store.closeSecretRequest(threadId, secretRequestId, status);
      answered.resolve({ status });
    };
    const cancel = () => close("cancelled");
    const timeout = setTimeout(() => close("expired"), QUESTION_INACTIVITY_TIMEOUT_MS);
    signal?.addEventListener("abort", cancel, { once: true });
    if (signal?.aborted) cancel();

    const outcome = await answered.promise;
    this.waiting.delete(secretRequestId);
    clearTimeout(timeout);
    signal?.removeEventListener("abort", cancel);
    return Result.ok(outcome);
  };

  answer(actorId: string, { threadId, messageId, answer }: NativeRpcInputs["secrets"]["answer"]) {
    return Result.gen(async function* (this: NativeSecretRequests) {
      const request = yield* this.store.readPendingSecretRequest(actorId, threadId, messageId);
      const finish = this.waiting.get(messageId);
      if (!finish) return Result.err(nativeFailure("stale", "Secret request is no longer pending"));
      if (answer.kind === "decline") {
        yield* this.store.settleSecretRequest(actorId, threadId, messageId, "declined");
        finish({ status: "declined" });
        return Result.ok({ ok: true as const });
      }
      const values = yield* requestedValues(request.view.fields, answer.values);
      const files = yield* Result.await(saveRequestedSecrets(this.dataDir, values));
      const settled = this.store.settleSecretRequest(actorId, threadId, messageId, "saved");
      if (settled.isErr()) {
        await deleteRequestedSecrets(Object.values(files));
        return Result.err(settled.error);
      }
      finish({ status: "saved", files });
      return Result.ok({ ok: true as const });
    }, this);
  }
}
