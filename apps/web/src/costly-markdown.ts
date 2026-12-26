import { countMarkdown, hasTooManyInlineMarkers } from "@stanley2058/lilac-client-protocol";
import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import { unified, type Processor } from "unified";

type Node = {
  readonly type: string;
  readonly position?: { readonly start: { offset?: number }; readonly end: { offset?: number } };
  readonly children?: readonly Node[];
};

const PARAGRAPHS: ReadonlySet<string> = new Set(["paragraph", "heading", "tableCell"]);

function withoutQuadraticConstructs(this: Processor): void {
  const data = this.data();
  data.micromarkExtensions = [
    ...(data.micromarkExtensions ?? []),
    {
      disable: {
        null: ["attention", "labelEnd", "strikethrough", "gfmPotentialFootnoteCall"],
      },
    },
  ];
}

const paragraphParser = unified()
  .use(remarkParse)
  .use(remarkGfm)
  .use(withoutQuadraticConstructs)
  .freeze();

function hasCostlyParagraph(text: string, node: Node): boolean {
  if (PARAGRAPHS.has(node.type))
    return hasTooManyInlineMarkers(
      text.slice(node.position?.start.offset, node.position?.end.offset),
    );
  return node.children?.some((child) => hasCostlyParagraph(text, child)) ?? false;
}

function hasBoundedTableRows(text: string): boolean {
  if (!text.startsWith("|")) return false;
  const lines = text.split(/\r\n?|\n/u);
  const end = lines.indexOf("");
  const table = end === -1 ? lines : lines.slice(0, end);
  if (
    table.length < 2 ||
    !table.every((line) => line.startsWith("|") && !hasTooManyInlineMarkers(line))
  )
    return false;
  if (end !== -1 && hasTooManyInlineMarkers(lines.slice(end).join("\n"))) return false;
  // Once GFM recognizes the header, each pipe-led row contains independent inline contexts.
  return paragraphParser.parse(table.slice(0, 2).join("\n")).children[0]?.type === "table";
}

export function isCostlyMarkdown(text: string): boolean {
  const { hasDeepLine, hasMarkedParagraph } = countMarkdown(text);
  if (hasDeepLine) return true;
  // A long table, tight list, or code block has no blank lines and counts as one paragraph so far.
  return (
    hasMarkedParagraph &&
    !hasBoundedTableRows(text) &&
    hasCostlyParagraph(text, paragraphParser.parse(text))
  );
}
