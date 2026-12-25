import { createORPCClient } from "@orpc/client";
import { RPCLink } from "@orpc/client/websocket";
import type { ContractRouterClient } from "@orpc/contract";
import type { NativeContract } from "../../src/rpc.ts";

export function createBrowserClient(socket: WebSocket): ContractRouterClient<NativeContract> {
  return createORPCClient(new RPCLink({ websocket: socket }));
}
