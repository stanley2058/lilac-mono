import { ResponsesContinuation } from "@stanley2058/lilac-utils/openai-responses-continuation";

import type { OpenAIResponseRequest } from "./protocol";

export class OpenAIResponsesContinuation extends ResponsesContinuation<OpenAIResponseRequest> {
  constructor(now?: () => number) {
    super({ reasonOrder: "request-first", conversations: "respected", now });
  }
}
