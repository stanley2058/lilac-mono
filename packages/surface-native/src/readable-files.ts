import type { DisplayMessage } from "@stanley2058/lilac-client-protocol";
import type { Nodes } from "mdast";
import { fromMarkdown, type CompileContext, type Token } from "mdast-util-from-markdown";
import { gfmFromMarkdown } from "mdast-util-gfm";
import { mathFromMarkdown } from "mdast-util-math";
import { gfm } from "micromark-extension-gfm";
import { math } from "micromark-extension-math";
import { isCostlyMarkdown } from "./markdown-cost";

type Span = { readonly start: number; readonly end: number };
type UploadLink = Span & {
  readonly uploadId: string;
  /** What the link shows; a definition shows nothing itself. */
  readonly label?: string;
  /** Where the URL is; a reference has none, because its definition holds it. */
  readonly destination?: Span;
};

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

const extensions = [gfm(), math()];
const mdastExtensions = [gfmFromMarkdown(), mathFromMarkdown()];

// Only the content of a confirmed top-level code block can be omitted from the parse
// budget. Keep offsets intact and check every proposed opener against the resulting tree.
function compactExamples(text: string) {
  const openers = new Set<number>();
  let open: { marker: string; start: number; body: number } | undefined;
  let offset = 0;
  let source = "";
  for (const match of text.matchAll(/^ {0,3}(`{3,}|~{3,})(.*)$/gmu)) {
    const [, marker = "", rest = ""] = match;
    if (!open) {
      if (marker.startsWith("`") && rest.includes("`")) continue;
      open = {
        marker,
        start: match.index + match[0].indexOf(marker),
        body: match.index + match[0].length,
      };
      continue;
    }
    if (!marker.startsWith(open.marker) || /[^ \t]/u.test(rest)) continue;
    openers.add(open.start);
    const size = match.index - open.body;
    source +=
      text.slice(offset, open.body) + (size < 2 ? "\n" : "\n" + "x".repeat(size - 2) + "\n");
    offset = match.index;
    open = undefined;
  }
  if (!openers.size) return;
  source += text.slice(offset);
  if (isCostlyMarkdown(source)) return;
  return { source, openers };
}

function confirmedExamples(tree: Extract<Nodes, { type: "root" }>, openers: Set<number>) {
  for (const node of tree.children)
    if (node.type === "code") openers.delete(node.position?.start.offset ?? -1);
  return openers.size === 0;
}

export function markdownDestinations(text: string) {
  const destinations = new Map<object, Span>();
  // Does what the parser does with a URL, and keeps its position, which the tree leaves out.
  function readDestination(this: CompileContext, token: Token): undefined {
    const url = this.resume();
    const node = this.stack.at(-1);
    if (!node || !("url" in node)) return;
    node.url = url;
    destinations.set(node, { start: token.start.offset, end: token.end.offset });
  }
  const bounded = isCostlyMarkdown(text) ? compactExamples(text) : { source: text };
  if (!bounded) return { nodes: [], destinations };
  const tree = fromMarkdown(bounded.source, {
    extensions,
    mdastExtensions: [
      ...mdastExtensions,
      {
        exit: {
          definitionDestinationString: readDestination,
          resourceDestinationString: readDestination,
        },
      },
    ],
  });
  if ("openers" in bounded && !confirmedExamples(tree, bounded.openers))
    return { nodes: [], destinations };
  return { nodes: nodesUnder(tree), destinations };
}

/**
 * Markdown that would stall Core to parse reports none, so its links stay as written and its files
 * are listed.
 */
function uploadLinks(text: string): UploadLink[] {
  if (!text.includes("/api/resources/")) return [];
  const { nodes, destinations } = markdownDestinations(text);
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
 * `resourceUri` is null for a reader that may see a file's name and type but must not receive a
 * URI, which alone can open the file.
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
