import type { DisplayMessage } from "@stanley2058/lilac-client-protocol";
import type { Nodes } from "mdast";
import { fromMarkdown, type CompileContext, type Token } from "mdast-util-from-markdown";
import { isCostlyMarkdown } from "./markdown-cost";

type Span = { readonly start: number; readonly end: number };
type UploadLink = Span & {
  readonly uploadId: string;
  /** What the link shows; a definition shows nothing itself. */
  readonly label?: string;
  /** Where the URL is; a reference has none, because its definition holds it. */
  readonly destination?: Span;
};

/** A node and everything under it, in document order. */
function nodesUnder(root: Nodes): Nodes[] {
  const nodes: Nodes[] = [];
  const pending: Nodes[] = [root];
  for (let node = pending.pop(); node; node = pending.pop()) {
    nodes.push(node);
    if ("children" in node) for (const child of node.children.toReversed()) pending.push(child);
  }
  return nodes;
}

function plainText(root: Nodes): string {
  return nodesUnder(root)
    .map((node) => {
      if (node.type === "image" || node.type === "imageReference") return node.alt ?? "";
      return "value" in node ? node.value : "";
    })
    .join("")
    .trim();
}

function uploadIdOf(url: string): string | undefined {
  return /^\/api\/resources\/([0-9a-f-]{36})$/u.exec(url)?.[1];
}

/**
 * The links, images, and definitions in message Markdown that point at web uploads. Markdown that
 * would stall Core to parse reports none, so its links stay as written and its files are listed.
 */
function uploadLinks(text: string): UploadLink[] {
  if (!text.includes("/api/resources/") || isCostlyMarkdown(text)) return [];
  const destinations = new Map<object, Span>();
  // Does what the parser does with a URL, and keeps its position, which the tree leaves out.
  function readDestination(this: CompileContext, token: Token): undefined {
    const url = this.resume();
    const node = this.stack.at(-1);
    if (!node || !("url" in node)) return;
    node.url = url;
    destinations.set(node, { start: token.start.offset, end: token.end.offset });
  }
  const tree = fromMarkdown(text, {
    mdastExtensions: [
      {
        exit: {
          definitionDestinationString: readDestination,
          resourceDestinationString: readDestination,
        },
      },
    ],
  });
  const nodes = nodesUnder(tree);
  const definitions = new Map<string, string>();
  for (const node of nodes)
    if (node.type === "definition" && !definitions.has(node.identifier))
      definitions.set(node.identifier, node.url);
  return nodes.flatMap((node): UploadLink[] => {
    const start = node.position?.start.offset;
    const end = node.position?.end.offset;
    if (start === undefined || end === undefined) return [];
    switch (node.type) {
      case "link":
      case "image":
      case "definition": {
        const uploadId = uploadIdOf(node.url);
        if (!uploadId) return [];
        const label = node.type === "definition" ? undefined : plainText(node);
        return [{ start, end, uploadId, label, destination: destinations.get(node) }];
      }
      case "linkReference":
      case "imageReference": {
        const uploadId = uploadIdOf(definitions.get(node.identifier) ?? "");
        return uploadId ? [{ start, end, uploadId, label: plainText(node) }] : [];
      }
      default:
        return [];
    }
  });
}

/**
 * Rewrites a message's files for an agent: web links to them become resource URIs, and files its
 * text does not link get a line of their own. `resourceUri` is null for a reader that may see a
 * file's name and type but must not receive a URI, which alone can open the file.
 */
export function withReadableFiles(
  message: DisplayMessage,
  resourceUri: ((uploadId: string) => string | undefined) | null,
): DisplayMessage {
  const files = message.parts.flatMap((part) => (part.type === "data-resource" ? [part.data] : []));
  const describe = (file: (typeof files)[number]) => {
    const uri = resourceUri?.(file.resourceId);
    return `[Attachment: ${file.name} | ${file.mediaType}${uri ? ` | ${uri}` : ""}]`;
  };
  const withoutUri = (uploadId: string, label: string) => {
    const file = files.find((candidate) => candidate.resourceId === uploadId);
    if (!resourceUri && file?.state === "ready") return describe(file);
    // Never blank, because the page already counted this message as shown.
    return label || file?.name.trim() || "file";
  };
  const source = message.parts
    .flatMap((part) => (part.type === "text" ? [part.text] : []))
    .join("");
  const edits = uploadLinks(source).flatMap(({ start, end, uploadId, label, destination }) => {
    const uri = resourceUri?.(uploadId);
    // A reference stays as written, because its definition gets the URI.
    if (uri && !destination) return [{ start, end: start, uploadId, text: "" }];
    if (uri && destination) return [{ ...destination, uploadId, text: uri }];
    return label === undefined ? [] : [{ start, end, uploadId, text: withoutUri(uploadId, label) }];
  });
  const linked = new Set<string>();
  let text = "";
  let position = 0;
  for (const edit of edits.toSorted((a, b) => a.start - b.start)) {
    // A link replaced whole takes the image inside it along.
    if (edit.start < position) continue;
    text += source.slice(position, edit.start) + edit.text;
    position = edit.end;
    linked.add(edit.uploadId);
  }
  text += source.slice(position);
  const unlinked = files.filter((file) => !linked.has(file.resourceId)).map(describe);
  const body = [...(text.trim() ? [text] : []), ...unlinked].join("\n");
  return {
    ...message,
    parts: [
      ...(body ? [{ type: "text" as const, text: body }] : []),
      ...message.parts.filter((part) => part.type !== "text"),
    ],
  };
}
