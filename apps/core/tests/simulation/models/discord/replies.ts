/** An answer of the REST API. */
export type Reply = { readonly status: number; readonly body?: unknown };

export function refusal(status: number, code: number, message: string): Reply {
  return { status, body: { message, code } };
}

export const UNKNOWN_MESSAGE = refusal(404, 10_008, "Unknown Message");
export const UNKNOWN_CHANNEL = refusal(404, 10_003, "Unknown Channel");
