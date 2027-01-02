import { running } from "../../engine/globals";
import type { Generation } from "../../engine/simulation";

/** One use of the `tools` program: what it is given, and by which environment. */
export type ToolUse = {
  readonly callable: string;
  readonly input: string;
  readonly cwd: string;
  readonly env: Readonly<Record<string, string | undefined>>;
};
/** What the tool server says, or nothing when it is gone before it answers. */
export type ToolAnswer =
  | { readonly status: "ok"; readonly value: unknown }
  | { readonly status: "error"; readonly error: { readonly message: string } };
type Handler = (request: Request) => Promise<Response>;

/** The servers of other people. */
export type Internet = {
  serves(url: string): boolean;
  fetch(generation: Generation, request: Request): Promise<Response>;
};

const LINK = "tools";
/** `TOOL_SERVER_BACKEND_URL` in restricted-bash.ts */
const LOCAL_SERVER = "localhost:8080";
/** As `lilacRequestHeaders` in apps/tool-bridge/client.ts */
const HEADERS = {
  "x-lilac-request-id": "LILAC_REQUEST_ID",
  "x-lilac-request-delivery-id": "LILAC_REQUEST_DELIVERY_ID",
  "x-lilac-session-id": "LILAC_SESSION_ID",
  "x-lilac-request-client": "LILAC_REQUEST_CLIENT",
  "x-lilac-tool-call-id": "LILAC_TOOL_CALL_ID",
  "x-lilac-control-capability": "LILAC_CONTROL_CAPABILITY",
  "x-lilac-subagent-profile": "LILAC_SUBAGENT_PROFILE",
  "x-lilac-current-turn-user-id": "LILAC_CURRENT_TURN_USER_ID",
};

/** The `tools` program that a command runs, and its way to the tool server of the Core that runs. */
export class ToolClient {
  readonly #servers = new WeakMap<Generation, Handler>();

  /** The request for which a call of the agent used the program. */
  readonly requests = new Map<string, string>();

  listen(generation: Generation, handler: Handler): void {
    this.#servers.set(generation, (request) => {
      const call = request.headers.get("x-lilac-tool-call-id");
      const requestId = request.headers.get("x-lilac-request-id");
      if (call && requestId) this.requests.set(call, requestId);
      return handler(request);
    });
  }

  /** The other servers that Core can ask, if the case has any. */
  internet: Internet | undefined;

  /** What Core itself asks: its own server, for a command of a restricted session, or one on the internet. */
  fetch(generation: Generation, request: Request): Promise<Response> {
    if (this.internet?.serves(request.url)) return this.internet.fetch(generation, request);
    const { host } = new URL(request.url);
    const handler = host === LOCAL_SERVER ? this.#servers.get(generation) : undefined;
    return handler ? handler(request) : generation.unsupported(`a request to ${host}`);
  }

  /** Sends one call. The returned function ends the program, which closes its connection. */
  use(
    generation: Generation,
    { callable, input, cwd, env }: ToolUse,
    answered: (answer: ToolAnswer | undefined) => void,
  ): () => void {
    const hungUp = new AbortController();
    const label = `${callable} for ${env.LILAC_TOOL_CALL_ID}`;
    let isOpen = true;
    const settle = (answer: ToolAnswer | undefined): void => {
      if (!isOpen) return;
      isOpen = false;
      answered(answer);
    };
    const headers = new Headers({ "Content-Type": "application/json", "x-lilac-cwd": cwd });
    for (const [header, variable] of Object.entries(HEADERS)) {
      const value = env[variable];
      if (value) headers.set(header, value);
    }
    const serve = async (): Promise<void> => {
      const handler = this.#servers.get(generation);
      if (!handler) return generation.unsupported("a tool server");
      const body = `{"callableId":${JSON.stringify(callable)},"input":${input}}`;
      const request = new Request("http://tools/call", {
        method: "POST",
        headers,
        body,
        signal: hungUp.signal,
      });
      const answer = (await (await handler(request)).json()) as ToolAnswer;
      generation.deliver(LINK, "<", label, () => settle(answer));
    };
    generation.deliver(LINK, ">", label, () => {
      if (generation.alive) generation.task(label, serve);
    });
    generation.onEnd(() => settle(undefined));
    return () => {
      if (!isOpen) return;
      isOpen = false;
      // The server hears of it, and that is Core.
      generation.hangUp(LINK, () => {
        if (generation.alive) running.run(generation, () => hungUp.abort());
      });
    };
  }
}
