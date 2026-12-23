import { createContext, useContext, useMemo, useRef, type ComponentProps } from "react";
import type { ExtraProps } from "react-markdown";
import { Copy } from "lucide-react";
import { sourceAttributes } from "../markdown-source";
import { tableCsv, tableRows } from "../table-copy";
import { CodeBlock } from "./CodeBlock";
import { IconButton, attempt } from "./ui";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "./ui/dropdown-menu";
import { toast } from "./ui/toast";

// Browsers take about 60 ms to lay out 1,000 cells, and do it again for each piece of an answer.
const MAX_CELLS = 5_000;

function countCells(node: ExtraProps["node"]): number {
  if (node?.tagName === "td" || node?.tagName === "th") return 1;
  let cells = 0;
  for (const child of node?.children ?? [])
    if (child.type === "element") cells += countCells(child);
  return cells;
}

export const MarkdownTableContext = createContext<ReadonlyMap<string, string>>(new Map());

export function MarkdownTable({ children, node }: ComponentProps<"table"> & ExtraProps) {
  const sources = useContext(MarkdownTableContext);
  const table = useRef<HTMLTableElement>(null);
  const source = sources.get(`${node?.position?.start.offset}:${node?.position?.end.offset}`);
  const large = useMemo(() => countCells(node) > MAX_CELLS, [node]);
  const copy = (format: "Markdown" | "CSV") => {
    if (!table.current) return;
    const value = format === "Markdown" ? source : tableCsv(tableRows(table.current));
    if (value === undefined) return;
    void attempt(
      async () => {
        await navigator.clipboard.writeText(value);
        toast.add({ title: `Table copied as ${format}` });
      },
      () => toast.add({ title: "Could not copy table", type: "error" }),
    );
  };
  if (large && source !== undefined)
    return (
      <div {...sourceAttributes(node)}>
        <CodeBlock source={source} language="markdown" />
      </div>
    );
  return (
    <div className="group/table my-3" data-ui="markdown-table">
      <div className="markdown-table">
        <table ref={table} {...sourceAttributes(node)}>
          {children}
        </table>
      </div>
      <div className="flex justify-end select-none" data-table-actions>
        <DropdownMenu>
          <DropdownMenuTrigger
            render={<IconButton label="Copy table" />}
            className="sm:opacity-0 group-hover/table:opacity-100 group-focus-within/table:opacity-100 data-popup-open:opacity-100"
          >
            <Copy />
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="w-auto">
            <DropdownMenuItem onClick={() => copy("Markdown")}>Copy as Markdown</DropdownMenuItem>
            <DropdownMenuItem onClick={() => copy("CSV")}>Copy as CSV</DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
    </div>
  );
}
