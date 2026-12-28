//! Finds the lines that a read asks for.
//!
//! The scan decodes the text as UTF-8, normalizes CRLF to LF, and counts Unicode code points, which
//! is how JavaScript's string iterator counts.

use std::io::Read;
use std::path::Path;

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use super::fsops::{hex, open_for_reading};
use super::hashline::HASHLINE_MAX_LINE_CHARS;
use crate::context::OperationContext;
use crate::errors::FsError;

/// Also the `nextStart` of a reply. `column` is 0-based and counts from the start of the line.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum TextStart {
    Offset {
        offset: u64,
    },
    Line {
        line: u64,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        column: Option<u64>,
    },
}

/// Core fills in the defaults and rounds the numbers.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WindowRequest {
    pub start: TextStart,
    pub max_lines: u64,
    pub max_characters: u64,
}

#[derive(Debug, Default)]
pub struct TextScan {
    pub window_lines: Vec<String>,
    pub total_lines: u64,
    pub selected_line_count: u64,
    pub first_selected_line_characters: u64,
    pub offset_start: Option<OffsetStart>,
    pub selected_next_line_offset: Option<u64>,
    /// The first selected line longer than hashline allows, with its UTF-16 length.
    pub hashline_overflow: Option<(u64, u64)>,
}

/// Where a read that starts at an offset begins.
#[derive(Debug, Clone, Copy)]
pub struct OffsetStart {
    pub line: u64,
    pub column: u64,
    pub offset: u64,
}

pub struct Scanner {
    start_line: u64,
    start_column: u64,
    start_offset: Option<u64>,
    offset_mode: bool,
    max_lines: u64,
    stored_line_limit: u64,
    stored_character_limit: u64,

    window_lines: Vec<String>,
    line_number: u64,
    selected_line_count: u64,
    stored_characters: u64,
    current_line: String,
    current_line_characters: u64,
    current_line_utf16: u64,
    first_selected_line_characters: u64,
    source_offset: u64,
    offset_start: Option<OffsetStart>,
    selected_next_line_offset: Option<u64>,
    hashline_overflow: Option<(u64, u64)>,
    pending_cr: bool,
}

impl Scanner {
    pub fn new(request: &WindowRequest) -> Self {
        let (start_line, start_column, start_offset, offset_mode) = match request.start {
            TextStart::Line { line, column } => (line, column.unwrap_or(0), None, false),
            TextStart::Offset { offset } => (1, 0, Some(offset), true),
        };
        Self {
            start_line,
            start_column,
            start_offset,
            offset_mode,
            max_lines: request.max_lines,
            stored_line_limit: request.max_characters + 2,
            stored_character_limit: request.max_characters + 1,
            window_lines: Vec::new(),
            line_number: 1,
            selected_line_count: 0,
            stored_characters: 0,
            current_line: String::new(),
            current_line_characters: 0,
            current_line_utf16: 0,
            first_selected_line_characters: 0,
            source_offset: 0,
            offset_start: None,
            selected_next_line_offset: None,
            hashline_overflow: None,
            pending_cr: false,
        }
    }

    fn resolve_offset_start(&mut self) {
        let Some(requested) = self.start_offset else {
            return;
        };
        if self.offset_start.is_none() && self.source_offset >= requested {
            self.start_here();
        }
    }

    fn start_here(&mut self) {
        self.offset_start = Some(OffsetStart {
            line: self.line_number,
            column: self.current_line_characters,
            offset: self.source_offset,
        });
    }

    fn is_current_line_selected(&self) -> bool {
        if !self.offset_mode {
            return self.line_number >= self.start_line
                && self.line_number < self.start_line + self.max_lines;
        }
        self.offset_start.is_some_and(|start| {
            self.line_number >= start.line && self.line_number < start.line + self.max_lines
        })
    }

    fn finish_line(&mut self, has_newline: bool) {
        self.resolve_offset_start();
        if self.is_current_line_selected() {
            if self.selected_line_count == 0 {
                self.first_selected_line_characters = self.current_line_characters;
            }
            if self.hashline_overflow.is_none()
                && self.current_line_utf16 > HASHLINE_MAX_LINE_CHARS as u64
            {
                self.hashline_overflow = Some((self.line_number, self.current_line_utf16));
            }
            if (self.window_lines.len() as u64) < self.stored_line_limit {
                self.window_lines
                    .push(std::mem::take(&mut self.current_line));
            }
            self.selected_line_count += 1;
            if has_newline {
                self.selected_next_line_offset = Some(self.source_offset + 1);
            }
        }
        self.current_line.clear();
        self.current_line_characters = 0;
        self.current_line_utf16 = 0;
    }

    fn consume_char(&mut self, character: char) {
        if character == '\n' {
            self.finish_line(true);
            self.source_offset += 1;
            self.line_number += 1;
            return;
        }
        self.resolve_offset_start();
        self.current_line_characters += 1;
        self.current_line_utf16 += character.len_utf16() as u64;
        if self.is_current_line_selected()
            && (self.offset_mode
                || self.line_number != self.start_line
                || self.current_line_characters > self.start_column)
            && self.stored_characters < self.stored_character_limit
        {
            self.current_line.push(character);
            self.stored_characters += 1;
        }
        self.source_offset += 1;
    }

    pub fn consume_text(&mut self, text: &str) {
        let mut chars = text.chars().peekable();
        if self.pending_cr {
            self.pending_cr = false;
            if chars.peek() != Some(&'\n') {
                self.consume_char('\r');
            }
        }
        while let Some(character) = chars.next() {
            if character == '\r' {
                match chars.peek() {
                    Some('\n') => continue,
                    None => {
                        self.pending_cr = true;
                        continue;
                    }
                    _ => {}
                }
            }
            self.consume_char(character);
        }
    }

    /// Ends a line without looking at its text, which only a scan by line can do.
    fn skip_line(&mut self) {
        self.line_number += 1;
    }

    fn skips_current_line(&self) -> bool {
        !self.offset_mode && !self.is_current_line_selected()
    }

    pub fn finish(mut self) -> TextScan {
        if self.pending_cr {
            self.pending_cr = false;
            self.consume_char('\r');
        }
        if self.offset_mode && self.offset_start.is_none() {
            self.start_here();
        }
        self.finish_line(false);
        TextScan {
            window_lines: self.window_lines,
            total_lines: self.line_number,
            selected_line_count: self.selected_line_count,
            first_selected_line_characters: self.first_selected_line_characters,
            offset_start: self.offset_start,
            selected_next_line_offset: self.selected_next_line_offset,
            hashline_overflow: self.hashline_overflow,
        }
    }
}

/// Replaces invalid sequences with U+FFFD like `StringDecoder`.
struct LossyDecoder {
    pending: Vec<u8>,
}

impl LossyDecoder {
    fn decode(&mut self, input: &[u8], out: &mut String) {
        let owned;
        let mut bytes: &[u8] = if self.pending.is_empty() {
            input
        } else {
            self.pending.extend_from_slice(input);
            owned = std::mem::take(&mut self.pending);
            &owned
        };
        loop {
            match std::str::from_utf8(bytes) {
                Ok(text) => {
                    out.push_str(text);
                    return;
                }
                Err(error) => {
                    let valid = error.valid_up_to();
                    // SAFETY: from_utf8 validated this prefix.
                    out.push_str(unsafe { std::str::from_utf8_unchecked(&bytes[..valid]) });
                    match error.error_len() {
                        Some(invalid) => {
                            out.push('\u{FFFD}');
                            bytes = &bytes[valid + invalid..];
                        }
                        None => {
                            // An incomplete sequence at the end may complete in the next chunk.
                            self.pending = bytes[valid..].to_vec();
                            return;
                        }
                    }
                }
            }
        }
    }

    fn finish(&mut self, out: &mut String) {
        if !self.pending.is_empty() {
            out.push_str(&String::from_utf8_lossy(&self.pending));
            self.pending.clear();
        }
    }
}

/// Returns the scan and the SHA-256 of the file.
pub fn scan_file(
    path: &Path,
    request: &WindowRequest,
    context: &OperationContext,
) -> Result<(TextScan, String), FsError> {
    let mut file = open_for_reading(path)?;
    let mut scanner = Scanner::new(request);
    let mut hasher = Sha256::new();
    let mut decoder = LossyDecoder {
        pending: Vec::new(),
    };
    let mut buffer = vec![0u8; 256 * 1024];
    let mut text = String::new();
    loop {
        context.check_cancelled()?;
        let read = file
            .read(&mut buffer)
            .map_err(|error| FsError::from_read(&error))?;
        if read == 0 {
            break;
        }
        hasher.update(&buffer[..read]);
        let mut bytes = &buffer[..read];
        while !bytes.is_empty() {
            // UTF-8 never uses LF inside a multibyte code point.
            let newline = bytes.iter().position(|byte| *byte == b'\n');
            let line;
            (line, bytes) = bytes.split_at(newline.map_or(bytes.len(), |index| index + 1));
            if scanner.skips_current_line() {
                if newline.is_some() {
                    scanner.skip_line();
                }
                continue;
            }
            text.clear();
            decoder.decode(line, &mut text);
            scanner.consume_text(&text);
        }
    }
    text.clear();
    decoder.finish(&mut text);
    scanner.consume_text(&text);
    Ok((scanner.finish(), hex(&hasher.finalize())))
}
