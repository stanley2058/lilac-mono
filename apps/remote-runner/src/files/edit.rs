//! Edits one file: replaces snippets, or lines at hashline anchors. An edit that fails leaves the
//! file as it was.

use std::ops::Range;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use super::Reply;
use super::access::Target;
use super::fsops::{read_text, sha256_hex, write_text};
use super::hashline::{HashlineEdit, HashlineFailure, apply_edits};
use super::read::Failure;
use super::text::{LineEndings, normalize_newlines};
use crate::context::OperationContext;
use crate::errors::FsError;

const NEWLINE: u16 = b'\n' as u16;

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EditFileRequest {
    #[serde(flatten)]
    access: EditAccess,
    edits: Vec<SnippetEdit>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HashlineEditFileRequest {
    #[serde(flatten)]
    access: EditAccess,
    edits: Vec<HashlineEdit>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct EditAccess {
    #[serde(flatten)]
    target: Target,
    expected_hash: Option<String>,
    /// What Core remembers from the last read or edit. Core looks it up by the real path in a `NOT_READ`
    /// reply, and then asks again.
    last_seen: Option<LastSeen>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct LastSeen {
    /// A link can lead to another file since Core looked this up.
    real_path: PathBuf,
    hash: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SnippetEdit {
    target: String,
    #[serde(default)]
    matching: Matching,
    new_text: String,
    #[serde(default)]
    occurrence: Occurrence,
    #[serde(default)]
    expected_matches: ExpectedMatches,
    /// For a regular expression, which only Core's JavaScript engine can match.
    search: Option<RegexSearch>,
}

/// What Core found in the text that a `SearchNeeded` reply gave it.
#[derive(Debug, Deserialize)]
#[serde(untagged)]
enum RegexSearch {
    Failed {
        error: String,
    },
    Done {
        count: usize,
        changes: Vec<FoundChange>,
    },
}

/// Positions count UTF-16 units.
#[derive(Debug, Deserialize)]
struct FoundChange {
    start: usize,
    end: usize,
    text: ReplacementText,
}

#[derive(Debug, Deserialize)]
#[serde(untagged)]
enum ReplacementText {
    Text(String),
    /// A regular expression can cut a surrogate pair in half, which a JSON string cannot carry.
    Units(Vec<u16>),
}

/// Core has to search the text for an edit and then ask again. The text follows as UTF-16LE.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct SearchNeeded {
    search_for_edit: usize,
}

#[derive(Debug, Default, Clone, Copy, PartialEq, Deserialize)]
#[serde(rename_all = "snake_case")]
enum Matching {
    #[default]
    Exact,
    Regex,
}

#[derive(Debug, Default, Clone, Copy, Deserialize)]
#[serde(rename_all = "snake_case")]
enum Occurrence {
    #[default]
    First,
    All,
}

#[derive(Debug, Clone, Copy, Deserialize)]
#[serde(untagged)]
enum ExpectedMatches {
    Count(i64),
    Any(Any),
}

#[derive(Debug, Clone, Copy, Deserialize)]
#[serde(rename_all = "snake_case")]
enum Any {
    Any,
}

impl Default for ExpectedMatches {
    fn default() -> Self {
        Self::Count(1)
    }
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct Edited<'a> {
    success: bool,
    resolved_path: &'a str,
    old_hash: &'a str,
    new_hash: String,
    changes_made: bool,
    replacements_made: usize,
}

#[derive(Debug, PartialEq)]
struct EditFailure {
    code: &'static str,
    message: String,
}

impl EditFailure {
    fn new(code: &'static str, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
        }
    }
}

impl From<HashlineFailure> for EditFailure {
    fn from(failure: HashlineFailure) -> Self {
        match failure {
            HashlineFailure::InvalidEdit(message) => Self::new("INVALID_EDIT", message),
            HashlineFailure::StaleAnchor(message) => Self::new("STALE_ANCHOR", message),
        }
    }
}

/// Why an edit has no new text yet.
#[derive(Debug, PartialEq)]
enum Unfinished {
    Failed(EditFailure),
    NeedsSearch { edit: usize, content: Vec<u16> },
}

impl<F: Into<EditFailure>> From<F> for Unfinished {
    fn from(failure: F) -> Self {
        Self::Failed(failure.into())
    }
}

pub fn edit_file(request: &EditFileRequest, context: &OperationContext) -> Result<Reply, FsError> {
    change_file(&request.access, context, |text| {
        replace_snippets(text, &request.edits)
    })
}

pub fn hashline_edit_file(
    request: &HashlineEditFileRequest,
    context: &OperationContext,
) -> Result<Reply, FsError> {
    change_file(&request.access, context, |text| {
        Ok((apply_edits(text, &request.edits)?, request.edits.len()))
    })
}

struct LoadedFile {
    text: String,
    hash: String,
}

fn change_file(
    access: &EditAccess,
    context: &OperationContext,
    edit: impl FnOnce(&str) -> Result<(String, usize), Unfinished>,
) -> Result<Reply, FsError> {
    let path = &access.target.path;
    let canonical = match access.target.resolve_existing("editFile") {
        Ok(canonical) => canonical,
        Err(error) => return Reply::for_file(None, &Failure::from_fs(path, error)),
    };
    let failed = |failure: Failure| Reply::for_file(Some(&canonical), &failure);
    let loaded = match load(access, &canonical) {
        Ok(loaded) => loaded,
        Err(failure) => return failed(failure),
    };
    let edited = edit(&loaded.text);
    context.check_cancelled()?;
    let (text, replacements_made) = match edited {
        Ok(edited) => edited,
        Err(Unfinished::NeedsSearch { edit, content }) => {
            let content = content.iter().flat_map(|unit| unit.to_le_bytes()).collect();
            let needed = SearchNeeded {
                search_for_edit: edit,
            };
            return Reply::for_file_with_bytes(Some(&canonical), &needed, content);
        }
        Err(Unfinished::Failed(failure)) => {
            return failed(
                Failure::new(path, failure.code, failure.message).with_current_hash(&loaded.hash),
            );
        }
    };
    let new_hash = sha256_hex(text.as_bytes());
    let changes_made = new_hash != loaded.hash;
    if changes_made {
        let _permit = context.start_write()?;
        if let Err(error) = write_text(&canonical, &text, false) {
            return failed(Failure::from_fs(path, error));
        }
    }
    let result = Edited {
        success: true,
        resolved_path: path,
        old_hash: &loaded.hash,
        new_hash,
        changes_made,
        replacements_made,
    };
    Reply::for_file(Some(&canonical), &result)
}

fn load(access: &EditAccess, canonical: &Path) -> Result<LoadedFile, Failure> {
    let path = &access.target.path;
    let text = read_text(canonical).map_err(|error| Failure::from_fs(path, error))?;
    let hash = sha256_hex(text.as_bytes());
    let given = access
        .expected_hash
        .as_ref()
        .filter(|hash| !hash.is_empty());
    let last_seen = access
        .last_seen
        .as_ref()
        .filter(|seen| seen.real_path == canonical)
        .map(|seen| &seen.hash);
    let Some(required) = given.or(last_seen) else {
        return Err(Failure::new(
            path,
            "NOT_READ",
            format!("File must be read before editing: {path}"),
        )
        .with_current_hash(&hash));
    };
    if *required != hash {
        return Err(Failure::new(
            path,
            "HASH_MISMATCH",
            format!("File has changed since last read: {path}"),
        )
        .with_current_hash(&hash));
    }
    Ok(LoadedFile { text, hash })
}

struct Change {
    range: Range<usize>,
    text: Vec<u16>,
}

/// Works on UTF-16 units, because a regular expression can match half of a surrogate pair.
fn replace_snippets(original: &str, edits: &[SnippetEdit]) -> Result<(String, usize), Unfinished> {
    let (mut endings, text) = LineEndings::split_from(original);
    let mut content: Vec<u16> = text.encode_utf16().collect();
    let mut replacements = 0;
    for (index, edit) in edits.iter().enumerate() {
        let Some(changes) = find_changes(edit, &content)? else {
            return Err(Unfinished::NeedsSearch {
                edit: index,
                content,
            });
        };
        replacements += changes.len();
        endings.endings = edited_endings(&content, &endings, &changes);
        content = apply_changes(&content, &changes);
    }
    let edited = String::from_utf16_lossy(&content);
    let lines: Vec<&str> = edited.split('\n').collect();
    Ok((endings.join(&lines), replacements))
}

/// Nothing when Core has to search first.
fn find_changes(edit: &SnippetEdit, content: &[u16]) -> Result<Option<Vec<Change>>, EditFailure> {
    let target = normalize_newlines(&edit.target);
    let new_text = normalize_newlines(&edit.new_text);
    if target.is_empty() {
        return Err(EditFailure::new("INVALID_EDIT", "target must not be empty"));
    }
    if edit.matching == Matching::Exact && target == new_text {
        return Err(EditFailure::new(
            "INVALID_EDIT",
            "newText is identical to target; edit would be a no-op",
        ));
    }
    if edit.matching == Matching::Regex {
        return edit
            .search
            .as_ref()
            .map(|search| regex_changes(edit, search, &target, content.len()))
            .transpose();
    }
    let limit = match edit.occurrence {
        Occurrence::First => 1,
        Occurrence::All => usize::MAX,
    };
    let new_text: Vec<u16> = new_text.encode_utf16().collect();
    let needle: Vec<u16> = target.encode_utf16().collect();
    let found = find_exact(content, &needle);
    check_match_count(found.len(), edit.expected_matches, &target)?;
    let changes = found.into_iter().take(limit).map(|start| Change {
        range: start..start + needle.len(),
        text: new_text.clone(),
    });
    Ok(Some(changes.collect()))
}

/// Knuth-Morris-Pratt, because a repetitive file makes a plain comparison at each position slow.
fn find_exact(content: &[u16], needle: &[u16]) -> Vec<usize> {
    // For each prefix, how much of its start its end repeats.
    let mut repeated = vec![0; needle.len()];
    let mut matched = 0;
    for index in 1..needle.len() {
        while matched > 0 && needle[index] != needle[matched] {
            matched = repeated[matched - 1];
        }
        matched += usize::from(needle[index] == needle[matched]);
        repeated[index] = matched;
    }
    let mut found = Vec::new();
    matched = 0;
    for (index, unit) in content.iter().enumerate() {
        while matched > 0 && *unit != needle[matched] {
            matched = repeated[matched - 1];
        }
        matched += usize::from(*unit == needle[matched]);
        if matched == needle.len() {
            found.push(index + 1 - needle.len());
            matched = 0;
        }
    }
    found
}

fn regex_changes(
    edit: &SnippetEdit,
    search: &RegexSearch,
    target: &str,
    content_length: usize,
) -> Result<Vec<Change>, EditFailure> {
    let (count, changes) = match search {
        RegexSearch::Failed { error } => return Err(EditFailure::new("INVALID_REGEX", error)),
        RegexSearch::Done { count, changes } => (*count, changes),
    };
    check_match_count(count, edit.expected_matches, target)?;
    let mut end = 0;
    for change in changes {
        if change.start < end || change.end < change.start || change.end > content_length {
            return Err(EditFailure::new(
                "UNKNOWN",
                "The matches of the regex do not fit the file",
            ));
        }
        end = change.end;
    }
    Ok(changes
        .iter()
        .map(|change| Change {
            range: change.start..change.end,
            text: match &change.text {
                ReplacementText::Text(text) => text.encode_utf16().collect(),
                ReplacementText::Units(units) => units.clone(),
            },
        })
        .collect())
}

fn check_match_count(
    found: usize,
    expected: ExpectedMatches,
    target: &str,
) -> Result<(), EditFailure> {
    if found == 0 {
        return Err(EditFailure::new(
            "NO_MATCHES",
            format!("No matches found for target: {target}"),
        ));
    }
    let ExpectedMatches::Count(expected) = expected else {
        return Ok(());
    };
    match (found as i64).cmp(&expected) {
        std::cmp::Ordering::Equal => Ok(()),
        std::cmp::Ordering::Greater => Err(EditFailure::new(
            "TOO_MANY_MATCHES",
            format!("Too many matches found ({found}); expected {expected} for target: {target}"),
        )),
        std::cmp::Ordering::Less => Err(EditFailure::new(
            "NOT_ENOUGH_MATCHES",
            format!("Not enough matches found ({found}); expected {expected} for target: {target}"),
        )),
    }
}

/// Lines that remain keep their ending, and so does a replaced line whose replacement has one.
fn edited_endings(content: &[u16], current: &LineEndings, changes: &[Change]) -> Vec<bool> {
    let mut remaining = content
        .iter()
        .enumerate()
        .filter(|(_, unit)| **unit == NEWLINE)
        .map(|(position, _)| position)
        .zip(current.endings.iter().copied())
        .peekable();
    let mut endings = Vec::with_capacity(current.endings.len());
    for change in changes {
        while let Some((_, ending)) =
            remaining.next_if(|(position, _)| *position < change.range.start)
        {
            endings.push(ending);
        }
        let mut removed = Vec::new();
        while let Some((_, ending)) =
            remaining.next_if(|(position, _)| *position < change.range.end)
        {
            removed.push(ending);
        }
        let added = change.text.iter().filter(|unit| **unit == NEWLINE).count();
        endings.extend(
            (0..added).map(|index| removed.get(index).copied().unwrap_or(current.default_crlf)),
        );
    }
    endings.extend(remaining.map(|(_, ending)| ending));
    endings
}

fn apply_changes(content: &[u16], changes: &[Change]) -> Vec<u16> {
    let mut result = Vec::with_capacity(content.len());
    let mut end = 0;
    for change in changes {
        result.extend_from_slice(&content[end..change.range.start]);
        result.extend_from_slice(&change.text);
        end = change.range.end;
    }
    result.extend_from_slice(&content[end..]);
    result
}

#[cfg(test)]
mod tests {
    use serde_json::{Value, json};

    use super::*;

    fn edited(original: &str, edits: Value) -> Result<String, Unfinished> {
        let edits: Vec<SnippetEdit> = serde_json::from_value(edits).unwrap();
        replace_snippets(original, &edits).map(|(text, _)| text)
    }

    fn failure_code(original: &str, edit: Value) -> &'static str {
        match edited(original, json!([edit])) {
            Err(Unfinished::Failed(failure)) => failure.code,
            other => panic!("expected a failure, got {other:?}"),
        }
    }

    #[test]
    fn keeps_line_endings() {
        let cases = [
            ("a\r\nb\nc\r\nd\n", "d", "D", "a\r\nb\nc\r\nD\n"),
            ("a\r\nb\r\n", "a\r\nb", "X", "X\r\n"),
            ("a\r\nb\r\n", "a", "x\ny", "x\r\ny\r\nb\r\n"),
        ];
        for (original, target, new_text, expected) in cases {
            let edits = json!([{ "target": target, "newText": new_text }]);
            assert_eq!(edited(original, edits).as_deref(), Ok(expected));
        }
    }

    #[test]
    fn finds_exact_matches_that_do_not_overlap() {
        let units = |text: &str| text.encode_utf16().collect::<Vec<u16>>();
        for (content, needle, expected) in [
            ("aaaaa", "aa", vec![0, 2]),
            ("aabaabaaa", "aabaaa", vec![3]),
            ("ababab", "abab", vec![0]),
            ("abc", "abcd", vec![]),
        ] {
            assert_eq!(find_exact(&units(content), &units(needle)), expected);
        }
    }

    #[test]
    fn asks_for_a_search_of_the_text_that_earlier_edits_left() {
        let regex = json!({ "target": "b.", "newText": "", "matching": "regex" });
        let edits = json!([{ "target": "a\r\n", "newText": "b\r\n" }, regex]);
        assert_eq!(
            edited("a\r\nc", edits),
            Err(Unfinished::NeedsSearch {
                edit: 1,
                content: "b\nc".encode_utf16().collect()
            })
        );
    }

    #[test]
    fn applies_what_a_search_found() {
        let found = |changes: Value| {
            json!([{
                "target": "x",
                "newText": "",
                "matching": "regex",
                "expectedMatches": "any",
                "search": { "count": 2, "changes": changes },
            }])
        };
        let half_pairs = json!([
            { "start": 0, "end": 1, "text": [0xd83d] },
            { "start": 1, "end": 2, "text": [0xde01] },
        ]);
        assert_eq!(
            edited("\u{1f600}", found(half_pairs)).as_deref(),
            Ok("\u{1f601}")
        );
        let outside = json!([{ "start": 1, "end": 9, "text": "" }]);
        assert!(edited("ab", found(outside)).is_err());
    }

    #[test]
    fn checks_the_number_of_matches() {
        let code = |edit: Value| failure_code("a a", edit);
        assert_eq!(code(json!({ "target": "b", "newText": "" })), "NO_MATCHES");
        assert_eq!(
            code(json!({ "target": "a", "newText": "" })),
            "TOO_MANY_MATCHES"
        );
        assert_eq!(
            code(json!({ "target": "a", "newText": "", "expectedMatches": 3 })),
            "NOT_ENOUGH_MATCHES"
        );
        assert_eq!(
            code(json!({
                "target": "(",
                "newText": "",
                "matching": "regex",
                "search": { "error": "Invalid regex: missing )" },
            })),
            "INVALID_REGEX"
        );
    }
}
