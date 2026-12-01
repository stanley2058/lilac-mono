export type CodeLanguage = {
  /** Fence info string written to Markdown; `null` writes a bare fence. */
  id: string | null;
  label: string;
  /** Symbol id in the Catppuccin file icon sprite. */
  icon: string;
  aliases?: readonly string[];
};

export const PLAIN_TEXT: CodeLanguage = { id: null, label: "Plain text", icon: "text" };

export const codeLanguages: readonly CodeLanguage[] = [
  PLAIN_TEXT,
  { id: "asm", label: "Assembly", icon: "assembly", aliases: ["assembly", "nasm"] },
  { id: "bash", label: "Bash", icon: "bash", aliases: ["sh", "shell", "zsh", "console"] },
  { id: "c", label: "C", icon: "c", aliases: ["h"] },
  { id: "cpp", label: "C++", icon: "cpp", aliases: ["c++", "cc", "cxx", "hpp"] },
  { id: "csharp", label: "C#", icon: "csharp", aliases: ["cs", "c#"] },
  { id: "css", label: "CSS", icon: "css" },
  { id: "dart", label: "Dart", icon: "dart" },
  { id: "diff", label: "Diff", icon: "diff", aliases: ["patch"] },
  { id: "dockerfile", label: "Dockerfile", icon: "docker", aliases: ["docker"] },
  { id: "elixir", label: "Elixir", icon: "elixir", aliases: ["ex", "exs"] },
  { id: "go", label: "Go", icon: "go", aliases: ["golang"] },
  { id: "graphql", label: "GraphQL", icon: "graphql", aliases: ["gql"] },
  { id: "haskell", label: "Haskell", icon: "haskell", aliases: ["hs"] },
  { id: "html", label: "HTML", icon: "html", aliases: ["htm"] },
  { id: "ini", label: "INI", icon: "properties", aliases: ["properties"] },
  { id: "java", label: "Java", icon: "java" },
  { id: "javascript", label: "JavaScript", icon: "javascript", aliases: ["js", "mjs", "cjs"] },
  { id: "json", label: "JSON", icon: "json", aliases: ["jsonc", "json5"] },
  { id: "jsx", label: "JSX", icon: "javascript-react" },
  { id: "kotlin", label: "Kotlin", icon: "kotlin", aliases: ["kt", "kts"] },
  { id: "lua", label: "Lua", icon: "lua" },
  { id: "makefile", label: "Makefile", icon: "makefile", aliases: ["make"] },
  { id: "markdown", label: "Markdown", icon: "markdown", aliases: ["md"] },
  { id: "nix", label: "Nix", icon: "nix" },
  { id: "php", label: "PHP", icon: "php" },
  { id: "powershell", label: "PowerShell", icon: "powershell", aliases: ["ps1", "pwsh"] },
  { id: "python", label: "Python", icon: "python", aliases: ["py"] },
  { id: "r", label: "R", icon: "r" },
  { id: "ruby", label: "Ruby", icon: "ruby", aliases: ["rb"] },
  { id: "rust", label: "Rust", icon: "rust", aliases: ["rs"] },
  { id: "scala", label: "Scala", icon: "scala" },
  { id: "scss", label: "SCSS", icon: "sass", aliases: ["sass"] },
  { id: "sql", label: "SQL", icon: "database" },
  { id: "svelte", label: "Svelte", icon: "svelte" },
  { id: "swift", label: "Swift", icon: "swift" },
  { id: "toml", label: "TOML", icon: "toml" },
  { id: "tsx", label: "TSX", icon: "typescript-react" },
  { id: "typescript", label: "TypeScript", icon: "typescript", aliases: ["ts", "mts", "cts"] },
  { id: "vue", label: "Vue", icon: "vue" },
  { id: "xml", label: "XML", icon: "xml", aliases: ["svg"] },
  { id: "yaml", label: "YAML", icon: "yaml", aliases: ["yml"] },
  { id: "zig", label: "Zig", icon: "zig" },
];

const plainTextIds = new Set(["text", "txt", "plaintext", "plain"]);

/** Resolves a fence info string, keeping unknown languages so drafts never lose them. */
export function codeLanguage(id: string | null | undefined): CodeLanguage {
  const key = id?.trim().toLowerCase();
  if (!key || plainTextIds.has(key)) return PLAIN_TEXT;
  const known = codeLanguages.find(
    (language) => language.id === key || language.aliases?.includes(key),
  );
  return known ?? { id: id!.trim(), label: id!.trim(), icon: "_file" };
}

function searchNames(language: CodeLanguage): string[] {
  return [language.label, language.id ?? "", ...(language.aliases ?? [])].map((name) =>
    name.toLowerCase(),
  );
}

/** Lists `current` first when it is a language outside the built-in list. */
export function searchCodeLanguages(query: string, current = PLAIN_TEXT): CodeLanguage[] {
  const languages = codeLanguages.includes(current) ? codeLanguages : [current, ...codeLanguages];
  const key = query.trim().toLowerCase();
  if (!key) return [...languages];
  const matches = languages.filter((language) =>
    searchNames(language).some((name) => name.includes(key)),
  );
  const prefix = (language: CodeLanguage) =>
    searchNames(language).some((name) => name.startsWith(key));
  return [...matches.filter(prefix), ...matches.filter((language) => !prefix(language))];
}
