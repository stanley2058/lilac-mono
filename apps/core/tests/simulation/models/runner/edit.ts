import { applyAnchoredEdit, type AnchoredEdit } from "./anchors";
import {
  failure,
  failureOf,
  hashOf,
  readText,
  resolveExisting,
  writeText,
  type Target,
} from "./paths";
import type { Unsupported } from "./read";

type Access = Target & {
  readonly expectedHash?: string;
  readonly lastSeen?: { readonly realPath: string; readonly hash: string };
};
export type EditRequest = Access & {
  readonly edits: ReadonlyArray<{
    readonly target: string;
    readonly matching?: string;
    readonly newText: string;
    readonly occurrence?: "first" | "all";
    readonly expectedMatches?: number | "any";
  }>;
};

export type AnchoredEditRequest = Access & { readonly edits: readonly AnchoredEdit[] };

/** An edit that is checked. `write` puts it into the file. */
export type PlannedEdit = { readonly reply: () => object; readonly write?: () => void };

export type Replaced =
  | { readonly text: string; readonly count: number }
  | { readonly code: string; readonly message: string };

function replaceSnippets(
  original: string,
  { edits }: EditRequest,
  unsupported: Unsupported,
): Replaced {
  let text = original;
  let count = 0;
  for (const { target, matching, newText, occurrence = "first", expectedMatches = 1 } of edits) {
    if (matching === "regex") return unsupported("an edit with a regular expression");
    const invalid = (message: string): Replaced => ({ code: "INVALID_EDIT", message });
    if (target === "") return invalid("target must not be empty");
    if (target === newText) return invalid("newText is identical to target; edit would be a no-op");
    const pieces = text.split(target);
    const found = pieces.length - 1;
    const about = `expected ${expectedMatches} for target: ${target}`;
    if (found === 0)
      return { code: "NO_MATCHES", message: `No matches found for target: ${target}` };
    if (expectedMatches !== "any" && found > expectedMatches)
      return { code: "TOO_MANY_MATCHES", message: `Too many matches found (${found}); ${about}` };
    if (expectedMatches !== "any" && found < expectedMatches)
      return {
        code: "NOT_ENOUGH_MATCHES",
        message: `Not enough matches found (${found}); ${about}`,
      };
    count += occurrence === "all" ? found : 1;
    text =
      occurrence === "all"
        ? pieces.join(newText)
        : `${pieces[0]}${newText}${pieces.slice(1).join(target)}`;
  }
  return { text, count };
}

export function planEdit(request: EditRequest, unsupported: Unsupported): PlannedEdit {
  return planChange(request, unsupported, (text) => replaceSnippets(text, request, unsupported));
}

export function planAnchoredEdit(
  request: AnchoredEditRequest,
  unsupported: Unsupported,
): PlannedEdit {
  const [edit, ...others] = request.edits;
  if (!edit || others.length > 0) return unsupported("several edits with anchors at once");
  return planChange(request, unsupported, (text) => applyAnchoredEdit(text, edit));
}

function planChange(
  request: Access,
  unsupported: Unsupported,
  change: (text: string) => Replaced,
): PlannedEdit {
  const file = request.path;
  let real: string | undefined;
  let text: string;
  try {
    real = resolveExisting(request, "editFile");
    text = readText(real);
  } catch (error) {
    const realPath = real;
    return { reply: () => ({ result: failureOf(file, error), realPath }) };
  }
  if (text.includes("\r")) return unsupported("an edit of a file with CRLF");
  const oldHash = hashOf(text);
  const refuse = (code: string, message: string): PlannedEdit => ({
    reply: () => ({ result: failure(file, code, message, oldHash), realPath: real }),
  });
  const seen = request.lastSeen?.realPath === real ? request.lastSeen.hash : undefined;
  const required = request.expectedHash || seen;
  if (!required) return refuse("NOT_READ", `File must be read before editing: ${file}`);
  if (required !== oldHash)
    return refuse("HASH_MISMATCH", `File has changed since last read: ${file}`);
  const replaced = change(text);
  if ("code" in replaced) return refuse(replaced.code, replaced.message);
  const newHash = hashOf(replaced.text);
  const changesMade = newHash !== oldHash;
  const reply = () => ({
    result: {
      success: true,
      resolvedPath: file,
      oldHash,
      newHash,
      changesMade,
      replacementsMade: replaced.count,
    },
    realPath: real,
  });
  return changesMade ? { reply, write: () => writeText(real, replaced.text) } : { reply };
}
