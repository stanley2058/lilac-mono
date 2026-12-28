//! String operations that count and trim like JavaScript.

/// The `\s` of a JavaScript regular expression, which `trim` also removes. Rust's own set lacks
/// U+FEFF and adds U+0085.
fn is_js_whitespace(character: char) -> bool {
    matches!(
        character,
        '\u{9}'..='\u{d}'
            | ' '
            | '\u{a0}'
            | '\u{1680}'
            | '\u{2000}'..='\u{200a}'
            | '\u{2028}'
            | '\u{2029}'
            | '\u{202f}'
            | '\u{205f}'
            | '\u{3000}'
            | '\u{feff}'
    )
}

pub fn js_trim(text: &str) -> &str {
    text.trim_matches(is_js_whitespace)
}

pub fn js_trim_start(text: &str) -> &str {
    text.trim_start_matches(is_js_whitespace)
}

pub fn js_trim_end(text: &str) -> &str {
    text.trim_end_matches(is_js_whitespace)
}

/// `Array.prototype.splice`, which cuts positions beyond the end down to it.
pub fn js_splice<T>(
    items: &mut Vec<T>,
    start: usize,
    count: usize,
    inserted: impl IntoIterator<Item = T>,
) {
    let start = start.min(items.len());
    let end = (start + count).min(items.len());
    items.splice(start..end, inserted);
}

/// The line endings of a text, so that an edit can keep them. The edit itself sees only LF.
pub struct LineEndings {
    /// True for each CRLF.
    pub endings: Vec<bool>,
    /// What a new line gets: the ending that most lines of the original have.
    pub default_crlf: bool,
}

impl LineEndings {
    /// Returns the endings and the text with every CRLF replaced.
    pub fn split_from(text: &str) -> (Self, String) {
        let mut endings = Vec::new();
        let mut previous = 0;
        for byte in text.bytes() {
            if byte == b'\n' {
                endings.push(previous == b'\r');
            }
            previous = byte;
        }
        let crlf = endings.iter().filter(|crlf| **crlf).count();
        let default_crlf = crlf * 2 > endings.len();
        let normalized = normalize_newlines(text);
        (
            Self {
                endings,
                default_crlf,
            },
            normalized,
        )
    }

    pub fn ending(&self, index: usize) -> &'static str {
        if self
            .endings
            .get(index)
            .copied()
            .unwrap_or(self.default_crlf)
        {
            "\r\n"
        } else {
            "\n"
        }
    }

    /// Replaces lines of the text. A new line gets the ending of the line whose place it takes.
    pub fn splice<S>(
        &mut self,
        lines: &mut Vec<S>,
        start: usize,
        count: usize,
        inserted: impl ExactSizeIterator<Item = S>,
    ) {
        let endings: Vec<bool> = (0..inserted.len())
            .map(|index| {
                let previous = (index < count).then(|| self.endings.get(start + index));
                previous.flatten().copied().unwrap_or(self.default_crlf)
            })
            .collect();
        js_splice(&mut self.endings, start, count, endings);
        js_splice(lines, start, count, inserted);
    }

    pub fn join<S: AsRef<str>>(&self, lines: &[S]) -> String {
        let mut text = String::new();
        for (index, line) in lines.iter().enumerate() {
            text.push_str(line.as_ref());
            if index + 1 < lines.len() {
                text.push_str(self.ending(index));
            }
        }
        text
    }
}

pub fn normalize_newlines(text: &str) -> String {
    text.replace("\r\n", "\n")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn trims_what_javascript_trims() {
        assert_eq!(js_trim("\u{feff}\u{a0} a \u{85}\u{2028}\n"), "a \u{85}");
        assert_eq!(js_trim_end(" a \u{3000}"), " a");
    }

    #[test]
    fn splices_past_the_end() {
        let mut items = vec![1, 2, 3];
        js_splice(&mut items, 2, 5, [9]);
        assert_eq!(items, [1, 2, 9]);
        js_splice(&mut items, 7, 1, [8]);
        assert_eq!(items, [1, 2, 9, 8]);
    }

    #[test]
    fn new_lines_get_the_common_ending() {
        let (endings, text) = LineEndings::split_from("a\r\nb\r\nc\nd");
        assert_eq!(text, "a\nb\nc\nd");
        assert_eq!(endings.endings, [true, true, false]);
        assert_eq!(
            endings.join(&["a", "b", "c", "d", "e"]),
            "a\r\nb\r\nc\nd\r\ne"
        );
        assert!(!LineEndings::split_from("a\r\nb\nc").0.default_crlf);
    }
}
