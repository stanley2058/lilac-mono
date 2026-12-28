//! Line anchors that carry a hash of the line, and edits that use them.

use serde::{Deserialize, Serialize};
use sha1::{Digest, Sha1};

use super::text::{LineEndings, js_trim, normalize_newlines};

/// In UTF-16 units. `packages/fs` names the same limit in tool messages.
pub const HASHLINE_MAX_LINE_CHARS: usize = 2_048;
const HASH_CHARS: usize = 4;

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HashlineWarning {
    code: &'static str,
    line: u64,
    max_length: usize,
    actual_length: u64,
    message: String,
}

impl HashlineWarning {
    pub fn new(line: u64, actual_length: u64) -> Self {
        Self {
            code: "LINE_TOO_LONG_FOR_HASHLINE",
            line,
            max_length: HASHLINE_MAX_LINE_CHARS,
            actual_length,
            message: format!(
                "Line {line} is too long for hashline mode ({actual_length} chars; max \
                 {HASHLINE_MAX_LINE_CHARS}). This response is downgraded and must not be used as \
                 an edit anchor. Use bash to inspect or modify this line instead."
            ),
        }
    }
}

fn line_hash(number: u64, line: &str) -> String {
    let digest = Sha1::digest(format!("{number}:{line}"));
    format!("{:02x}{:02x}", digest[0], digest[1])
}

pub fn format_line(number: u64, line: &str) -> String {
    format!("{number}#{}:{line}", line_hash(number, line))
}

pub fn format_window(lines: &[String], start_line: u64) -> String {
    lines
        .iter()
        .zip(start_line..)
        .map(|(line, number)| format_line(number, line))
        .collect::<Vec<_>>()
        .join("\n")
}

#[derive(Debug, Deserialize)]
#[serde(tag = "op", rename_all = "snake_case")]
pub enum HashlineEdit {
    Replace {
        pos: String,
        end: Option<String>,
        lines: Option<Replacement>,
    },
    Append {
        pos: String,
        lines: Option<Replacement>,
    },
    Prepend {
        pos: String,
        lines: Option<Replacement>,
    },
}

#[derive(Debug, Deserialize)]
#[serde(untagged)]
pub enum Replacement {
    Text(String),
    Lines(Vec<String>),
}

#[derive(Debug, PartialEq)]
pub enum HashlineFailure {
    InvalidEdit(String),
    StaleAnchor(String),
}

#[derive(Debug, Clone, Copy, PartialEq)]
enum Placement {
    Prepend,
    Replace { end_line: usize },
    Append,
}

struct NormalizedEdit {
    line: usize,
    placement: Placement,
    lines: Vec<String>,
    index: usize,
}

struct Anchor<'a> {
    /// A JavaScript number, because the digits can exceed every integer type.
    line: f64,
    hash: String,
    text: &'a str,
}

/// Splits `12#ab3f` from what follows it.
fn split_anchor(text: &str) -> Option<(&str, &str, &str)> {
    let digits = text.bytes().take_while(u8::is_ascii_digit).count();
    let hash = text[digits..].strip_prefix('#')?;
    let is_hash = hash.len() >= HASH_CHARS
        && hash.as_bytes()[..HASH_CHARS]
            .iter()
            .all(u8::is_ascii_hexdigit);
    (digits > 0 && is_hash).then(|| (&text[..digits], &hash[..HASH_CHARS], &hash[HASH_CHARS..]))
}

fn parse_anchor(input: &str) -> Option<Anchor<'_>> {
    let text = js_trim(input);
    let (digits, hash, rest) = split_anchor(text)?;
    let continues_word = rest
        .bytes()
        .next()
        .is_some_and(|byte| byte.is_ascii_alphanumeric() || byte == b'_');
    let line: f64 = digits.parse().ok()?;
    let valid = !continues_word && line.is_finite() && line >= 1.0;
    valid.then(|| Anchor {
        line,
        hash: hash.to_ascii_lowercase(),
        text,
    })
}

/// The text after an anchor that a model copied into a replacement line.
fn strip_prefix(line: &str) -> Option<&str> {
    let (_, _, rest) = split_anchor(line)?;
    rest.strip_prefix(':')
        .filter(|text| !text.contains(['\n', '\r', '\u{2028}', '\u{2029}']))
}

fn replacement_lines(replacement: &Option<Replacement>) -> Vec<String> {
    let lines: Vec<String> = match replacement {
        None => return Vec::new(),
        Some(Replacement::Text(text)) => normalize_newlines(text)
            .split('\n')
            .map(str::to_string)
            .collect(),
        Some(Replacement::Lines(lines)) => lines
            .iter()
            .map(|line| line.strip_suffix('\r').unwrap_or(line).to_string())
            .collect(),
    };
    let mut copied = lines.iter().filter(|line| !line.is_empty()).peekable();
    if copied.peek().is_none() || !copied.all(|line| strip_prefix(line).is_some()) {
        return lines;
    }
    lines
        .iter()
        .map(|line| strip_prefix(line).unwrap_or(line).to_string())
        .collect()
}

fn nearby_anchors(lines: &[&str], target: usize) -> String {
    let start = target.saturating_sub(1).max(1);
    let end = lines.len().min(target + 1);
    (start..=end)
        .map(|number| {
            let marker = if number == target { ">>>" } else { "   " };
            format!("{marker} {}", format_line(number as u64, lines[number - 1]))
        })
        .collect::<Vec<_>>()
        .join("\n")
}

fn validate_anchor(lines: &[&str], input: &str) -> Result<usize, HashlineFailure> {
    let Some(anchor) = parse_anchor(input) else {
        return Err(HashlineFailure::InvalidEdit(format!(
            "Invalid hashline anchor: {input}"
        )));
    };
    if anchor.line > lines.len() as f64 {
        return Err(HashlineFailure::StaleAnchor(format!(
            "Stale anchor {}: file now has only {} lines.",
            anchor.text,
            lines.len()
        )));
    }
    let number = anchor.line as usize;
    if line_hash(number as u64, lines[number - 1]) != anchor.hash {
        return Err(HashlineFailure::StaleAnchor(format!(
            "Stale anchor {}. Re-read the file and use the current anchors.\n{}",
            anchor.text,
            nearby_anchors(lines, number)
        )));
    }
    Ok(number)
}

fn normalize_edit(
    edit: &HashlineEdit,
    lines: &[&str],
    index: usize,
) -> Result<NormalizedEdit, HashlineFailure> {
    let (pos, end, replacement) = match edit {
        HashlineEdit::Replace { pos, end, lines } => (pos, end.as_deref(), lines),
        HashlineEdit::Append { pos, lines } | HashlineEdit::Prepend { pos, lines } => {
            (pos, None, lines)
        }
    };
    let line = validate_anchor(lines, pos)?;
    let placement = match edit {
        HashlineEdit::Append { .. } => Placement::Append,
        HashlineEdit::Prepend { .. } => Placement::Prepend,
        HashlineEdit::Replace { .. } => {
            let end = end.filter(|end| !end.is_empty());
            let end_line = end.map_or(Ok(line), |end| validate_anchor(lines, end))?;
            if end_line < line {
                return Err(HashlineFailure::InvalidEdit(format!(
                    "Invalid hashline range {pos} -> {}",
                    end.unwrap_or_default()
                )));
            }
            Placement::Replace { end_line }
        }
    };
    Ok(NormalizedEdit {
        line,
        placement,
        lines: replacement_lines(replacement),
        index,
    })
}

fn overlap(a: &NormalizedEdit, b: &NormalizedEdit) -> bool {
    let inserts_into = |line: usize, start: usize, end: usize| {
        // One replaced line can have text added before and after it.
        start != end && line >= start && line <= end
    };
    match (a.placement, b.placement) {
        (Placement::Replace { end_line: a_end }, Placement::Replace { end_line: b_end }) => {
            a_end >= b.line && b_end >= a.line
        }
        (Placement::Replace { end_line }, _) => inserts_into(b.line, a.line, end_line),
        (_, Placement::Replace { end_line }) => inserts_into(a.line, b.line, end_line),
        _ => false,
    }
}

fn check_overlaps(edits: &[NormalizedEdit]) -> Result<(), HashlineFailure> {
    for (position, left) in edits.iter().enumerate() {
        if let Some(right) = edits[position + 1..]
            .iter()
            .find(|right| overlap(left, right))
        {
            return Err(HashlineFailure::InvalidEdit(format!(
                "Overlapping hashline edits are not supported (edits {} and {}).",
                left.index + 1,
                right.index + 1
            )));
        }
    }
    Ok(())
}

pub fn apply_edits(content: &str, edits: &[HashlineEdit]) -> Result<String, HashlineFailure> {
    let (mut endings, text) = LineEndings::split_from(content);
    let original: Vec<&str> = text.split('\n').collect();
    let mut normalized = edits
        .iter()
        .enumerate()
        .map(|(index, edit)| normalize_edit(edit, &original, index))
        .collect::<Result<Vec<_>, _>>()?;
    check_overlaps(&normalized)?;

    // From the end of the file to its start, so that the line numbers stay right.
    normalized.sort_by_key(|edit| {
        let precedence = match edit.placement {
            Placement::Prepend => 0,
            Placement::Replace { .. } => 1,
            Placement::Append => 2,
        };
        std::cmp::Reverse((edit.line, precedence, edit.index))
    });
    let mut lines: Vec<String> = original.iter().map(|line| line.to_string()).collect();
    for edit in normalized {
        let (start, count) = match edit.placement {
            Placement::Prepend => (edit.line - 1, 0),
            Placement::Append => (edit.line, 0),
            Placement::Replace { end_line } => (edit.line - 1, end_line + 1 - edit.line),
        };
        endings.splice(&mut lines, start, count, edit.lines.into_iter());
    }
    Ok(endings.join(&lines))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn anchor(number: u64, line: &str) -> String {
        format!("{number}#{}", line_hash(number, line))
    }

    fn text(lines: &str) -> Option<Replacement> {
        Some(Replacement::Text(lines.to_string()))
    }

    fn replace(pos: String, end: Option<String>, lines: &str) -> HashlineEdit {
        HashlineEdit::Replace {
            pos,
            end,
            lines: text(lines),
        }
    }

    fn message(failure: HashlineFailure) -> String {
        match failure {
            HashlineFailure::InvalidEdit(message) | HashlineFailure::StaleAnchor(message) => {
                message
            }
        }
    }

    #[test]
    fn hashes_the_number_and_the_text_of_a_line() {
        assert_eq!(format_line(2, "two"), "2#7820:two");
    }

    #[test]
    fn keeps_each_line_ending() {
        let cases = [
            ("one\r\ntwo\r\n", anchor(2, "two"), "one\r\nnew\r\n"),
            ("a\r\nb\nc\r\nd\n", anchor(4, "d"), "a\r\nb\nc\r\nnew\n"),
        ];
        for (content, pos, expected) in cases {
            assert_eq!(
                apply_edits(content, &[replace(pos, None, "new")]),
                Ok(expected.to_string())
            );
        }
    }

    #[test]
    fn combines_edits_and_removes_copied_anchors() {
        let edits = [
            replace(
                anchor(1, "a"),
                Some(anchor(2, "b")),
                &format!("{}\n{}", format_line(1, "A"), format_line(2, "B")),
            ),
            HashlineEdit::Append {
                pos: format_line(3, "c"),
                lines: Some(Replacement::Lines(vec!["d\r".to_string()])),
            },
            HashlineEdit::Prepend {
                pos: anchor(3, "c"),
                lines: text("x"),
            },
        ];
        assert_eq!(
            apply_edits("a\nb\nc\n", &edits),
            Ok("A\nB\nx\nc\nd\n".to_string())
        );
    }

    #[test]
    fn explains_unusable_anchors() {
        let fails = |edits: &[HashlineEdit]| message(apply_edits("a\nb", edits).unwrap_err());
        assert_eq!(
            fails(&[replace("zz".to_string(), None, "")]),
            "Invalid hashline anchor: zz"
        );
        assert_eq!(
            fails(&[replace("9#abcd".to_string(), None, "")]),
            "Stale anchor 9#abcd: file now has only 2 lines."
        );
        assert_eq!(
            fails(&[replace("1#0000".to_string(), None, "")]),
            format!(
                "Stale anchor 1#0000. Re-read the file and use the current anchors.\n>>> {}\n    {}",
                format_line(1, "a"),
                format_line(2, "b")
            )
        );
        assert_eq!(
            fails(&[
                replace(anchor(1, "a"), Some(anchor(2, "b")), ""),
                replace(anchor(2, "b"), None, "")
            ]),
            "Overlapping hashline edits are not supported (edits 1 and 2)."
        );
    }
}
