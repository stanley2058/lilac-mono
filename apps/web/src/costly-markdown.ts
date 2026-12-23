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

export function isCostlyMarkdown(text: string): boolean {
  const { hasDeepLine, hasMarkedParagraph } = countMarkdown(text);
  if (hasDeepLine) return true;
  // A long table, tight list, or code block has no blank lines and counts as one paragraph so far.
  return hasMarkedParagraph && hasCostlyParagraph(text, paragraphParser.parse(text));
}
