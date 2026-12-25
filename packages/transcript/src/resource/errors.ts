import { TaggedError } from "better-result";

export class ResourceInvalidUri extends TaggedError("ResourceInvalidUri")<{
  readonly message: string;
}> {}

export class ResourceNotFound extends TaggedError("ResourceNotFound")<{
  readonly message: string;
}> {}

export class ResourceOriginUnavailable extends TaggedError("ResourceOriginUnavailable")<{
  readonly retryable: boolean;
  readonly message: string;
}> {}

export class ResourceUnsupportedClassification extends TaggedError(
  "ResourceUnsupportedClassification",
)<{
  readonly message: string;
}> {}

export class ResourceTooLarge extends TaggedError("ResourceTooLarge")<{
  readonly limit: number;
  readonly limitKind: "resource" | "operation";
  readonly observedBytes?: number;
  readonly message: string;
}> {}

export class ResourceCacheUnavailable extends TaggedError("ResourceCacheUnavailable")<{
  readonly retryable: boolean;
  readonly message: string;
}> {}

export class ResourceIntegrityFailure extends TaggedError("ResourceIntegrityFailure")<{
  readonly message: string;
}> {}

export class ResourceCancelled extends TaggedError("ResourceCancelled")<{
  readonly message: string;
}> {}

export class ResourceAlreadyExists extends TaggedError("ResourceAlreadyExists")<{
  readonly message: string;
}> {}

export class ResourceWriteFailed extends TaggedError("ResourceWriteFailed")<{
  readonly message: string;
}> {}

export class ResourceStoreFailure extends TaggedError("ResourceStoreFailure")<{
  readonly operation: string;
  readonly message: string;
}> {}

export class ResourceIdCollisionExhausted extends TaggedError("ResourceIdCollisionExhausted")<{
  readonly message: string;
}> {}

export type ResourceAccessError =
  | ResourceInvalidUri
  | ResourceNotFound
  | ResourceOriginUnavailable
  | ResourceUnsupportedClassification
  | ResourceTooLarge
  | ResourceCacheUnavailable
  | ResourceIntegrityFailure
  | ResourceCancelled
  | ResourceAlreadyExists
  | ResourceWriteFailed;

export type ResourceRegistrationError = ResourceStoreFailure | ResourceIdCollisionExhausted;
