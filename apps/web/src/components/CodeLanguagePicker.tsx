import { useId, useState, type KeyboardEvent } from "react";
import { Check, ChevronDown, Search } from "lucide-react";
import { codeLanguage, searchCodeLanguages, type CodeLanguage } from "../code-languages";
import { FileIcon } from "./FileIcon";
import { Button } from "./ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "./ui/popover";

export function CodeLanguagePicker({
  language,
  disabled,
  onChange,
  onClose,
}: {
  language: string | null;
  disabled?: boolean;
  onChange: (language: string | null) => void;
  /** Runs after choosing a language or pressing Escape, so the caller can refocus its editor. */
  onClose?: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState("");
  const [highlighted, setHighlighted] = useState(0);
  const listId = useId();
  const current = codeLanguage(language);
  // Every composer code block has a picker, so closed ones skip building the language list.
  const results = open ? searchCodeLanguages(search, current) : [];
  // Disabling the editor closes the popup so it cannot reopen when the editor is enabled again.
  if (disabled && open) setOpen(false);
  function openChange(next: boolean, reason?: string) {
    setOpen(next);
    setSearch("");
    const index = searchCodeLanguages("", current).indexOf(current);
    setHighlighted(next ? Math.max(0, index) : 0);
    // An outside press already moved focus where the user clicked.
    if (!next && (reason === undefined || reason === "escape-key")) onClose?.();
  }
  function choose(item: CodeLanguage) {
    onChange(item.id);
    openChange(false);
  }
  function keyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const step = event.key === "ArrowDown" ? 1 : -1;
      setHighlighted((index) => (index + step + results.length) % Math.max(1, results.length));
      return;
    }
    if (event.key !== "Enter" || event.nativeEvent.isComposing) return;
    event.preventDefault();
    const item = results[highlighted];
    if (item) choose(item);
  }
  return (
    <Popover open={open} onOpenChange={(next, details) => openChange(next, details.reason)}>
      <PopoverTrigger
        render={
          <Button
            variant="ghost"
            size="xs"
            disabled={disabled}
            aria-label={`Code language: ${current.label}`}
            data-ui="code-language-picker"
            className="max-w-48 text-muted-foreground"
          />
        }
      >
        <FileIcon name="" icon={current.icon} />
        <span className="truncate">{current.label}</span>
        <ChevronDown />
      </PopoverTrigger>
      <PopoverContent
        align="start"
        className="max-h-[min(20rem,var(--available-height))] w-56 gap-0 p-0"
        finalFocus={false}
      >
        <label className="flex h-9 shrink-0 items-center gap-2 border-b border-border/60 px-3 text-muted-foreground">
          <Search className="size-4 shrink-0" />
          <input
            role="combobox"
            aria-label="Search languages"
            aria-controls={listId}
            aria-expanded
            aria-activedescendant={results[highlighted] ? `${listId}-${highlighted}` : undefined}
            placeholder="Search languages"
            autoFocus
            value={search}
            onChange={(event) => {
              setSearch(event.target.value);
              setHighlighted(0);
            }}
            onKeyDown={keyDown}
            className="min-w-0 flex-1 bg-transparent text-sm text-foreground outline-none placeholder:text-muted-foreground"
          />
        </label>
        <div
          id={listId}
          role="listbox"
          aria-label="Languages"
          className="min-h-0 flex-1 overflow-y-auto p-(--ui-inset-menu)"
        >
          {results.map((item, index) => (
            <div
              key={item.id ?? ""}
              id={`${listId}-${index}`}
              role="option"
              // The popup mounts after opening, so the row scrolls itself into view.
              ref={index === highlighted ? scrollIntoView : undefined}
              aria-selected={index === highlighted}
              className="flex cursor-default items-center gap-2 rounded-menu-item px-2.5 py-1.5 aria-selected:bg-accent aria-selected:text-accent-foreground"
              onPointerMove={() => setHighlighted(index)}
              onClick={() => choose(item)}
            >
              <FileIcon name="" icon={item.icon} />
              <span className="min-w-0 flex-1 truncate">{item.label}</span>
              {item.id === current.id ? <Check className="size-4 shrink-0" /> : null}
            </div>
          ))}
          {results.length ? null : (
            <p className="px-2.5 py-4 text-sm text-muted-foreground">No matching languages</p>
          )}
        </div>
      </PopoverContent>
    </Popover>
  );
}

function scrollIntoView(row: HTMLElement | null) {
  row?.scrollIntoView({ block: "nearest" });
}
