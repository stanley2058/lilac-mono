//! Reads: a window of a text file, a window of text that Core streams, and plain bytes.

use std::io::Read;
use std::path::PathBuf;

use serde::{Deserialize, Serialize};

use super::Reply;
use super::access::Target;
use super::fsops::{read_all, read_prefix, sha256_hex, stat};
use super::hashline::{HashlineWarning, format_window};
use super::scan::{Scanner, TextScan, TextStart, WindowRequest, scan_file};
use crate::context::OperationContext;
use crate::errors::FsError;

const MIN_READ_BYTES: u64 = 4;
const MAX_PREFIX_BYTES: u64 = 65_536;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Format {
    Raw,
    Numbered,
    Hashline,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReadFileRequest {
    #[serde(flatten)]
    target: Target,
    #[serde(flatten)]
    window: WindowRequest,
    max_bytes: Option<u64>,
    format: Format,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TextWindowRequest {
    resolved_path: String,
    file_hash: String,
    #[serde(flatten)]
    window: WindowRequest,
    max_bytes: u64,
    format: Format,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReadFileBytesRequest {
    #[serde(flatten)]
    target: Target,
    max_bytes: Option<u64>,
    prefix_bytes: Option<u64>,
}

#[derive(Debug, Serialize)]
pub struct Failure {
    success: bool,
    #[serde(rename = "resolvedPath")]
    resolved_path: String,
    #[serde(rename = "currentHash", skip_serializing_if = "Option::is_none")]
    current_hash: Option<String>,
    error: FailureDetails,
}

#[derive(Debug, Serialize)]
struct FailureDetails {
    code: String,
    message: String,
}

impl Failure {
    pub fn new(path: &str, code: &str, message: impl Into<String>) -> Self {
        Self {
            success: false,
            resolved_path: path.to_string(),
            current_hash: None,
            error: FailureDetails {
                code: code.to_string(),
                message: message.into(),
            },
        }
    }

    pub fn from_fs(path: &str, error: FsError) -> Self {
        let code = match error.code.as_str() {
            "ENOENT" => "NOT_FOUND",
            "EACCES" | "EPERM" => "PERMISSION",
            _ => "UNKNOWN",
        };
        Self::new(path, code, error.message)
    }

    pub fn with_current_hash(self, hash: &str) -> Self {
        Self {
            current_hash: Some(hash.to_string()),
            ..self
        }
    }
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct TextWindow {
    success: bool,
    resolved_path: String,
    file_hash: String,
    start_line: u64,
    end_line: u64,
    total_lines: u64,
    has_more_lines: bool,
    truncated_by_chars: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    next_start: Option<TextStart>,
    #[serde(skip_serializing_if = "Option::is_none")]
    warnings: Option<[HashlineWarning; 1]>,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    degraded_from_hashline: bool,
    #[serde(flatten)]
    content: Content,
}

#[derive(Debug, Serialize)]
#[serde(tag = "format", rename_all = "snake_case")]
enum Content {
    Raw {
        content: String,
    },
    Numbered {
        #[serde(rename = "numberedContent")]
        content: String,
    },
    Hashline {
        #[serde(rename = "hashlineContent")]
        content: String,
    },
}

pub fn read_file(request: &ReadFileRequest, context: &OperationContext) -> Result<Reply, FsError> {
    let path = &request.target.path;
    let failed = |error: FsError| Reply::for_file(None, &Failure::from_fs(path, error));
    let canonical = match request.target.resolve_existing("readFile") {
        Ok(canonical) => canonical,
        Err(error) => return failed(error),
    };
    if request
        .max_bytes
        .is_some_and(|limit| limit < MIN_READ_BYTES)
    {
        let message = "readFile maxBytes must be at least 4 to fit one Unicode character";
        return Reply::for_file(None, &Failure::new(path, "UNKNOWN", message));
    }
    match scan_file(&canonical, &request.window, context) {
        Ok((scan, hash)) => {
            let max_bytes = request.max_bytes.unwrap_or(u64::MAX);
            let shown = render(&request.window, scan, path, hash, max_bytes, request.format);
            Reply::for_file(Some(&canonical), &shown)
        }
        Err(error) => failed(error),
    }
}

/// The text must be UTF-8. A byte order mark at its start is not part of it.
pub fn text_window(
    request: &TextWindowRequest,
    context: &OperationContext,
) -> Result<Reply, FsError> {
    let invalid = || {
        FsError::other(
            "EILSEQ",
            "The encoded data was not valid for encoding utf-8",
        )
    };
    let mut input = context.input.clone();
    let mut scanner = Scanner::new(&request.window);
    let mut buffer = vec![0u8; 256 * 1024];
    let mut pending = Vec::new();
    let mut at_start = true;
    loop {
        let read = input
            .read(&mut buffer)
            .map_err(|error| FsError::from_read(&error))?;
        if read == 0 {
            break;
        }
        pending.extend_from_slice(&buffer[..read]);
        let (text, rest) = match std::str::from_utf8(&pending) {
            Ok(text) => (text, pending.len()),
            Err(error) if error.error_len().is_some() => return Err(invalid()),
            Err(error) => {
                let valid = error.valid_up_to();
                let text = std::str::from_utf8(&pending[..valid]).map_err(|_| invalid())?;
                (text, valid)
            }
        };
        if text.is_empty() {
            continue;
        }
        let text = if at_start {
            text.strip_prefix('\u{feff}').unwrap_or(text)
        } else {
            text
        };
        at_start = false;
        scanner.consume_text(text);
        pending.drain(..rest);
    }
    if !pending.is_empty() {
        return Err(invalid());
    }
    Reply::json(&render(
        &request.window,
        scanner.finish(),
        &request.resolved_path,
        request.file_hash.clone(),
        request.max_bytes,
        request.format,
    ))
}

pub fn read_file_bytes(
    request: &ReadFileBytesRequest,
    context: &OperationContext,
) -> Result<Reply, FsError> {
    let path = &request.target.path;
    context.check_cancelled()?;
    match load_bytes(request) {
        Ok(LoadedBytes::Refused(failure)) => Reply::for_file(None, &failure),
        Ok(LoadedBytes::Loaded {
            canonical,
            bytes,
            total_bytes,
        }) => {
            let loaded = BytesRead {
                success: true,
                resolved_path: path,
                file_hash: sha256_hex(&bytes),
                bytes_length: bytes.len(),
                total_bytes,
            };
            Reply::for_file_with_bytes(Some(&canonical), &loaded, bytes)
        }
        Err(error) => Reply::for_file(None, &Failure::from_fs(path, error)),
    }
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct BytesRead<'a> {
    success: bool,
    resolved_path: &'a str,
    file_hash: String,
    bytes_length: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    total_bytes: Option<u64>,
}

enum LoadedBytes {
    Refused(Failure),
    Loaded {
        canonical: PathBuf,
        bytes: Vec<u8>,
        /// The size of the file when only its start was read.
        total_bytes: Option<u64>,
    },
}

fn load_bytes(request: &ReadFileBytesRequest) -> Result<LoadedBytes, FsError> {
    let path = &request.target.path;
    let canonical = request.target.resolve_existing("readFile")?;
    if let Some(limit) = request.prefix_bytes {
        if !(1..=MAX_PREFIX_BYTES).contains(&limit) {
            return Ok(LoadedBytes::Refused(Failure::new(
                path,
                "UNKNOWN",
                "Prefix size must be between 1 and 65536 bytes",
            )));
        }
        let (bytes, total) = read_prefix(&canonical, limit)?;
        return Ok(LoadedBytes::Loaded {
            canonical,
            bytes,
            total_bytes: Some(total),
        });
    }
    if let Some(limit) = request.max_bytes {
        let stats = stat(&canonical)?;
        if stats.kind == "file" && stats.size > limit {
            return Ok(LoadedBytes::Refused(Failure::new(
                path,
                "MEDIA_TOO_LARGE",
                format!(
                    "File is too large to inline ({} bytes; maximum {limit} bytes): {path}",
                    stats.size
                ),
            )));
        }
    }
    Ok(LoadedBytes::Loaded {
        bytes: read_all(&canonical)?,
        canonical,
        total_bytes: None,
    })
}

struct Output {
    text: String,
    format: Format,
    degraded: bool,
    warnings: Option<[HashlineWarning; 1]>,
}

fn format_lines(
    lines: &[String],
    format: Format,
    start: (u64, u64),
    window_end_line: u64,
    overflow: Option<(u64, u64)>,
) -> Output {
    let (start_line, start_column) = start;
    let raw = |degraded: bool, warnings| Output {
        text: lines.join("\n"),
        format: Format::Raw,
        degraded,
        warnings,
    };
    match format {
        Format::Raw => raw(false, None),
        Format::Numbered => {
            let digits = window_end_line.max(start_line).to_string().len();
            let numbered: Vec<String> = lines
                .iter()
                .zip(start_line..)
                .map(|(line, number)| format!("{number:>digits$}| {line}"))
                .collect();
            Output {
                text: numbered.join("\n"),
                format,
                degraded: false,
                warnings: None,
            }
        }
        // An anchor needs the whole line.
        Format::Hashline if start_column > 0 => raw(true, None),
        Format::Hashline => match overflow {
            Some((line, length)) => raw(true, Some([HashlineWarning::new(line, length)])),
            None => Output {
                text: format_window(lines, start_line),
                format,
                degraded: false,
                warnings: None,
            },
        },
    }
}

/// Cuts the text at a character, and returns how many characters remain.
fn cut_text(text: &mut String, max_characters: u64, max_bytes: u64) -> u64 {
    let mut count = 0;
    let mut end = 0;
    for character in text.chars() {
        if count == max_characters || (end + character.len_utf8()) as u64 > max_bytes {
            break;
        }
        count += 1;
        end += character.len_utf8();
    }
    text.truncate(end);
    count
}

fn count_characters(text: &str) -> u64 {
    text.chars().count() as u64
}

fn render(
    request: &WindowRequest,
    scan: TextScan,
    resolved_path: &str,
    file_hash: String,
    max_bytes: u64,
    format: Format,
) -> impl Serialize {
    let (start_line, start_column) = match (request.start, scan.offset_start) {
        (TextStart::Line { line, column }, _) => (
            line.min(scan.total_lines + 1),
            column.unwrap_or(0).min(scan.first_selected_line_characters),
        ),
        (TextStart::Offset { .. }, Some(start)) => (start.line, start.column),
        (TextStart::Offset { .. }, None) => (scan.total_lines, 0),
    };
    let window_end_line = start_line + scan.selected_line_count - 1;
    let mut output = format_lines(
        &scan.window_lines,
        format,
        (start_line, start_column),
        window_end_line,
        scan.hashline_overflow,
    );
    let ends_with_newline = matches!(request.start, TextStart::Offset { .. })
        && scan.selected_line_count >= request.max_lines
        && scan.selected_next_line_offset.is_some();
    if ends_with_newline {
        output.text.push('\n');
    }
    let mut characters = count_characters(&output.text);
    let too_large = characters > request.max_characters || output.text.len() as u64 > max_bytes;
    if too_large && output.format != Format::Raw {
        output.format = Format::Raw;
        output.degraded |= format == Format::Hashline;
        output.text = scan.window_lines.join("\n");
        if ends_with_newline {
            output.text.push('\n');
        }
        characters = count_characters(&output.text);
    }

    let truncated_by_chars = characters > request.max_characters;
    let shown = cut_text(&mut output.text, request.max_characters, max_bytes);
    let truncated = truncated_by_chars || shown < characters.min(request.max_characters);
    let complete_lines = if truncated {
        output.text.bytes().filter(|byte| *byte == b'\n').count() as u64
    } else {
        scan.selected_line_count
    };
    let end_line = start_line + complete_lines - 1;
    let has_more_lines = truncated || end_line < scan.total_lines;
    let next_start = has_more_lines.then(|| match (request.start, scan.offset_start) {
        (TextStart::Offset { .. }, start) => {
            let start_offset = start.map_or(0, |start| start.offset);
            TextStart::Offset {
                offset: match scan.selected_next_line_offset {
                    _ if truncated => start_offset + shown,
                    Some(next_line) => next_line,
                    None => start_offset,
                },
            }
        }
        _ if truncated => TextStart::Line {
            line: start_line + complete_lines,
            column: Some(if complete_lines == 0 {
                start_column + shown
            } else {
                let last_line = output.text.rsplit('\n').next().unwrap_or_default();
                count_characters(last_line)
            }),
        },
        _ => TextStart::Line {
            line: start_line + scan.selected_line_count,
            column: (scan.selected_line_count == 0 && start_column > 0).then_some(start_column),
        },
    });

    TextWindow {
        success: true,
        resolved_path: resolved_path.to_string(),
        file_hash,
        start_line,
        end_line,
        total_lines: scan.total_lines,
        has_more_lines,
        truncated_by_chars,
        next_start,
        warnings: output.warnings,
        degraded_from_hashline: output.degraded,
        content: match output.format {
            Format::Raw => Content::Raw {
                content: output.text,
            },
            Format::Numbered => Content::Numbered {
                content: output.text,
            },
            Format::Hashline => Content::Hashline {
                content: output.text,
            },
        },
    }
}

#[cfg(test)]
mod tests {
    use serde_json::{Value, json};

    use super::*;

    /// Feeds the text in pieces of `size` characters.
    fn window(text: &str, size: usize, request: Value) -> Value {
        let defaults = json!({
            "resolvedPath": "/a",
            "fileHash": "hash",
            "start": { "type": "line", "line": 1 },
            "maxLines": 100,
            "maxCharacters": 100,
            "maxBytes": 1_000,
            "format": "raw",
        });
        let (Value::Object(mut fields), Value::Object(given)) = (defaults, request) else {
            panic!("expected objects");
        };
        fields.extend(given);
        let request: TextWindowRequest = serde_json::from_value(Value::Object(fields)).unwrap();
        let mut scanner = Scanner::new(&request.window);
        let characters: Vec<char> = text.chars().collect();
        for piece in characters.chunks(size) {
            scanner.consume_text(&piece.iter().collect::<String>());
        }
        let shown = render(
            &request.window,
            scanner.finish(),
            &request.resolved_path,
            request.file_hash,
            request.max_bytes,
            request.format,
        );
        serde_json::to_value(shown).unwrap()
    }

    fn assert_shows(shown: &Value, expected: Value) {
        let Value::Object(expected) = expected else {
            panic!("expected an object");
        };
        for (name, value) in expected {
            assert_eq!(
                shown.get(&name).unwrap_or(&Value::Null),
                &value,
                "{name} of {shown}"
            );
        }
    }

    #[test]
    fn normalizes_crlf_and_pages_by_characters_at_every_piece_size() {
        for size in 1..6 {
            let shown = window("a\r\n\u{1f600}\r\nb", size, json!({ "maxCharacters": 3 }));
            assert_shows(
                &shown,
                json!({
                    "content": "a\n\u{1f600}",
                    "totalLines": 3,
                    "truncatedByChars": true,
                    "nextStart": { "type": "line", "line": 2, "column": 1 },
                }),
            );
        }
    }

    #[test]
    fn keeps_a_carriage_return_that_ends_the_text() {
        assert_shows(
            &window("one\r", 2, json!({})),
            json!({ "content": "one\r" }),
        );
    }

    #[test]
    fn cuts_bytes_between_characters_and_continues_without_a_gap() {
        let read = |start: Value, limit: u64| {
            let request = json!({ "start": start, "maxBytes": limit });
            window("A\u{1f600}B\u{e9}C", 3, request)
        };
        let first = read(json!({ "type": "offset", "offset": 0 }), 5);
        assert_shows(
            &first,
            json!({
                "content": "A\u{1f600}",
                "nextStart": { "type": "offset", "offset": 2 },
                "hasMoreLines": true,
                "truncatedByChars": false,
            }),
        );
        assert_shows(
            &read(first["nextStart"].clone(), 4),
            json!({ "content": "B\u{e9}C", "hasMoreLines": false, "nextStart": null }),
        );
    }

    #[test]
    fn falls_back_to_raw_when_a_format_does_not_fit() {
        for format in ["numbered", "hashline"] {
            let request = json!({ "format": format, "maxBytes": 4 });
            assert_shows(
                &window("\u{1f600}x\nnext", 4, request),
                json!({
                    "format": "raw",
                    "content": "\u{1f600}",
                    "nextStart": { "type": "line", "line": 1, "column": 1 },
                    "degradedFromHashline": if format == "hashline" { json!(true) } else { Value::Null },
                }),
            );
        }
    }

    #[test]
    fn numbers_lines_to_the_width_of_the_last_one() {
        let text = "x\n".repeat(11);
        let request = json!({
            "format": "numbered",
            "start": { "type": "line", "line": 9 },
            "maxLines": 2,
        });
        assert_shows(
            &window(&text, 50, request),
            json!({ "numberedContent": " 9| x\n10| x", "endLine": 10, "totalLines": 12 }),
        );
    }

    #[test]
    fn gives_no_anchors_for_a_line_that_is_too_long() {
        let text = "x".repeat(2_049);
        let request = json!({ "format": "hashline", "maxCharacters": 5_000, "maxBytes": 5_000 });
        let shown = window(&text, 100, request);
        assert_shows(
            &shown,
            json!({ "format": "raw", "degradedFromHashline": true }),
        );
        assert_eq!(shown["warnings"][0]["actualLength"], 2_049);
    }
}
