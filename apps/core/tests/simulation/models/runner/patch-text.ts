export type Chunk = {
  readonly oldLines: string[];
  readonly newLines: string[];
  readonly context: string | undefined;
  atEnd: boolean;
};

export type Hunk =
  | { readonly type: "add"; readonly path: string; readonly contents: string }
  | { readonly type: "delete"; readonly path: string }
  | {
      readonly type: "update";
      readonly path: string;
      readonly movePath: string | undefined;
      readonly chunks: readonly Chunk[];
    };

export class PatchRejected extends Error {}

/** Reads a patch as src/files/patch_text.rs does, without the heredoc that a model can put around it. */
export function parsePatch(patchText: string): readonly Hunk[] {
  const lines = patchText.trim().replaceAll("\r\n", "\n").split("\n");
  const begin = lines.findIndex((line) => line.trim() === "*** Begin Patch");
  const end = lines.findIndex((line) => line.trim() === "*** End Patch");
  if (begin < 0 || end <= begin)
    throw new PatchRejected("Invalid patch format: missing Begin/End markers");
  const hunks: Hunk[] = [];
  let index = begin + 1;
  const isBody = (): boolean => index < lines.length && !lines[index]!.startsWith("***");
  /** The next line that has text, after which a blank one is only a separator. */
  const following = (): string => lines.slice(index).find((line) => line.trim() !== "") ?? "";
  const headed = (prefix: string): string | undefined => {
    const line = lines[index]!;
    return line.startsWith(prefix) ? line.slice(prefix.length).trim() || undefined : undefined;
  };

  const addedText = (): string => {
    const contents: string[] = [];
    while (isBody()) {
      const line = lines[index]!;
      index += 1;
      if (line.trim() === "" && following().startsWith("***")) continue;
      if (line !== "" && !line.startsWith("+"))
        throw new PatchRejected("Invalid add line: expected + prefix");
      contents.push(line.slice(1));
    }
    return contents.join("\n");
  };

  const readChunk = (context: string): Chunk => {
    const chunk: Chunk = {
      oldLines: [],
      newLines: [],
      context: context || undefined,
      atEnd: false,
    };
    while (index < lines.length) {
      const line = lines[index]!;
      if (line === "*** End of File") {
        index += 1;
        chunk.atEnd = true;
        break;
      }
      if (line.startsWith("@@") || line.startsWith("***")) break;
      index += 1;
      if (line === "" && /^(?:@@|\*\*\*)/u.test(following())) continue;
      const sign = line[0] ?? " ";
      if (!" -+".includes(sign))
        throw new PatchRejected("Invalid update chunk: expected prefixed lines");
      if (sign !== "+") chunk.oldLines.push(line.slice(1));
      if (sign !== "-") chunk.newLines.push(line.slice(1));
    }
    return chunk;
  };

  const updateChunks = (): readonly Chunk[] => {
    const chunks: Chunk[] = [];
    while (isBody()) {
      const line = lines[index]!;
      if (line.trim() !== "" && !line.startsWith("@@")) break;
      index += 1;
      if (line.trim() !== "") chunks.push(readChunk(line.slice(2).trim()));
    }
    if (chunks.length === 0 || isBody())
      throw new PatchRejected("Invalid update chunk: expected prefixed lines");
    return chunks;
  };

  while (index < end) {
    const added = headed("*** Add File:");
    const deleted = headed("*** Delete File:");
    const updated = headed("*** Update File:");
    index += 1;
    if (added) hunks.push({ type: "add", path: added, contents: addedText() });
    if (deleted) hunks.push({ type: "delete", path: deleted });
    if (!updated) continue;
    const movePath = lines[index]?.startsWith("*** Move to:") ? headed("*** Move to:") : undefined;
    if (movePath) index += 1;
    hunks.push({ type: "update", path: updated, movePath, chunks: updateChunks() });
  }
  if (hunks.length === 0) throw new PatchRejected("patch rejected: empty patch");
  return hunks;
}
