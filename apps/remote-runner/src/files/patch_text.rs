//! Parses the text of a `*** Begin Patch` patch.

use super::text::{js_trim, js_trim_start, normalize_newlines};

#[derive(Debug, Clone, PartialEq)]
pub struct UpdateChunk {
    pub old_lines: Vec<String>,
    pub new_lines: Vec<String>,
    pub change_context: Option<String>,
    pub is_end_of_file: bool,
}

#[derive(Debug, Clone, PartialEq)]
pub enum Hunk {
    Add {
        path: String,
        contents: String,
    },
    Delete {
        path: String,
    },
    Update {
        path: String,
        move_path: Option<String>,
        chunks: Vec<UpdateChunk>,
    },
}

const END_OF_FILE: &str = "*** End of File";

pub fn parse(patch: &str) -> Result<Vec<Hunk>, &'static str> {
    let normalized = normalize_newlines(js_trim(patch));
    let lines: Vec<&str> = strip_heredoc(&normalized).split('\n').collect();
    let marker = |text: &str| lines.iter().position(|line| js_trim(line) == text);
    let markers = marker("*** Begin Patch").zip(marker("*** End Patch"));
    let Some((begin, end)) = markers.filter(|(begin, end)| begin < end) else {
        return Err("Invalid patch format: missing Begin/End markers");
    };

    let mut parser = Parser {
        following: following_content_lines(&lines),
        lines,
        index: begin + 1,
    };
    let mut hunks = Vec::new();
    while parser.index < end {
        let Some(header) = parser.header() else {
            parser.index += 1;
            continue;
        };
        hunks.push(match header {
            Header::Add(path) => Hunk::Add {
                path,
                contents: parser
                    .add_contents()
                    .ok_or("Invalid add line: expected + prefix")?,
            },
            Header::Delete(path) => Hunk::Delete { path },
            Header::Update(path, move_path) => Hunk::Update {
                path,
                move_path,
                chunks: parser
                    .update_chunks()
                    .filter(|chunks| !chunks.is_empty())
                    .ok_or("Invalid update chunk: expected prefixed lines")?,
            },
        });
    }
    if hunks.is_empty() {
        return Err("patch rejected: empty patch");
    }
    Ok(hunks)
}

/// The patch without the `<<EOF` wrapper that models copy from shell examples.
fn strip_heredoc(input: &str) -> &str {
    heredoc_body(input).unwrap_or(input)
}

/// The input is trimmed, so it has to end with the closing word.
fn heredoc_body(input: &str) -> Option<&str> {
    let opener = match input.strip_prefix("cat") {
        Some(rest) => Some(js_trim_start(rest)).filter(|opener| opener.len() < rest.len())?,
        None => input,
    };
    let quoted = opener.strip_prefix("<<")?;
    let named = quoted.strip_prefix(['\'', '"']).unwrap_or(quoted);
    let word_end = named
        .find(|character: char| character != '_' && !character.is_ascii_alphanumeric())
        .filter(|end| *end > 0)?;
    let (word, rest) = named.split_at(word_end);
    let rest = rest.strip_prefix(['\'', '"']).unwrap_or(rest);
    let before_word = rest.strip_suffix(word)?.strip_suffix('\n')?;
    // Blank lines after the opening line belong to it.
    let blank = before_word.len() - js_trim_start(before_word).len();
    let start = before_word[..blank].rfind('\n')? + 1;
    Some(&before_word[start..])
}

/// For each line, the next one that is not blank. Computed ahead, so that skipping a blank separator
/// stays linear in the number of blank lines.
fn following_content_lines<'a>(lines: &[&'a str]) -> Vec<&'a str> {
    let mut following = vec![""; lines.len()];
    let mut next = "";
    for index in (0..lines.len()).rev() {
        following[index] = next;
        if !js_trim(lines[index]).is_empty() {
            next = lines[index];
        }
    }
    following
}

enum Header {
    Add(String),
    Delete(String),
    Update(String, Option<String>),
}

struct Parser<'a> {
    lines: Vec<&'a str>,
    following: Vec<&'a str>,
    index: usize,
}

impl<'a> Parser<'a> {
    fn current(&self) -> Option<&'a str> {
        self.lines.get(self.index).copied()
    }

    /// The current line unless it starts the next section.
    fn body_line(&self) -> Option<&'a str> {
        self.current().filter(|line| !line.starts_with("***"))
    }

    /// Steps over the header if the current line is one.
    fn header(&mut self) -> Option<Header> {
        let line = self.current()?;
        let path_after = |prefix: &str| {
            line.strip_prefix(prefix)
                .map(|path| js_trim(path).to_string())
                .filter(|path| !path.is_empty())
        };
        if let Some(path) = path_after("*** Add File:") {
            self.index += 1;
            return Some(Header::Add(path));
        }
        if let Some(path) = path_after("*** Delete File:") {
            self.index += 1;
            return Some(Header::Delete(path));
        }
        let path = path_after("*** Update File:")?;
        self.index += 1;
        let move_path = self
            .current()
            .and_then(|line| line.strip_prefix("*** Move to:"))
            .map(|path| js_trim(path).to_string());
        if move_path.is_some() {
            self.index += 1;
        }
        Some(Header::Update(path, move_path))
    }

    fn add_contents(&mut self) -> Option<String> {
        let mut contents: Vec<&str> = Vec::new();
        while let Some(line) = self.body_line() {
            let following = self.following[self.index];
            self.index += 1;
            if js_trim(line).is_empty() && following.starts_with("***") {
                continue;
            }
            let is_content = line.is_empty() || line.starts_with('+');
            if !is_content {
                return None;
            }
            contents.push(line.get(1..).unwrap_or_default());
        }
        (self.index < self.lines.len()).then(|| contents.join("\n"))
    }

    fn update_chunks(&mut self) -> Option<Vec<UpdateChunk>> {
        let mut chunks = Vec::new();
        while let Some(line) = self.body_line() {
            if js_trim(line).is_empty() {
                self.index += 1;
                continue;
            }
            let context = js_trim(line.strip_prefix("@@")?);
            self.index += 1;
            chunks.push(self.update_chunk(context)?);
        }
        Some(chunks)
    }

    fn update_chunk(&mut self, context: &str) -> Option<UpdateChunk> {
        let mut chunk = UpdateChunk {
            old_lines: Vec::new(),
            new_lines: Vec::new(),
            change_context: (!context.is_empty()).then(|| context.to_string()),
            is_end_of_file: false,
        };
        while let Some(line) = self.current() {
            if line == END_OF_FILE {
                self.index += 1;
                chunk.is_end_of_file = true;
                break;
            }
            if line.starts_with("@@") || line.starts_with("***") {
                break;
            }
            let following = self.following[self.index];
            self.index += 1;
            // Only a truly empty line can be a separator; " " is an empty context line.
            if line.is_empty() && (following.starts_with("@@") || following.starts_with("***")) {
                continue;
            }
            let text = line.get(1..).unwrap_or_default().to_string();
            match line.as_bytes().first() {
                None | Some(b' ') => {
                    chunk.old_lines.push(text.clone());
                    chunk.new_lines.push(text);
                }
                Some(b'-') => chunk.old_lines.push(text),
                Some(b'+') => chunk.new_lines.push(text),
                Some(_) => return None,
            }
        }
        Some(chunk)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn parse_body(body: &str) -> Result<Vec<Hunk>, &'static str> {
        parse(&format!("*** Begin Patch\n{body}\n*** End Patch"))
    }

    fn update(path: &str, chunks: Vec<UpdateChunk>) -> Hunk {
        Hunk::Update {
            path: path.to_string(),
            move_path: None,
            chunks,
        }
    }

    fn chunk(old: &[&str], new: &[&str]) -> UpdateChunk {
        let owned = |lines: &[&str]| lines.iter().map(|line| line.to_string()).collect();
        UpdateChunk {
            old_lines: owned(old),
            new_lines: owned(new),
            change_context: None,
            is_end_of_file: false,
        }
    }

    #[test]
    fn keeps_colons_in_paths_and_reads_crlf() {
        let patch = "*** Begin Patch\r\n*** Update File: a:b\r\n*** Move to: c:d\r\n@@\r\n-before\r\n\
                     +after\r\n*** End of File\r\n*** End Patch";
        assert_eq!(
            parse(patch),
            Ok(vec![Hunk::Update {
                path: "a:b".to_string(),
                move_path: Some("c:d".to_string()),
                chunks: vec![UpdateChunk {
                    is_end_of_file: true,
                    ..chunk(&["before"], &["after"])
                }],
            }])
        );
    }

    #[test]
    fn a_blank_line_with_a_space_is_context_and_an_empty_one_can_separate() {
        assert_eq!(
            parse_body("*** Update File: a\n@@\n+x\n "),
            Ok(vec![update("a", vec![chunk(&[""], &["x", ""])])])
        );
        assert_eq!(
            parse_body("*** Update File: a\n@@\n-a\n+b\n\n@@\n c\n\n-d"),
            Ok(vec![update(
                "a",
                vec![chunk(&["a"], &["b"]), chunk(&["c", "", "d"], &["c", ""])]
            )])
        );
    }

    #[test]
    fn reads_added_files_and_heredocs() {
        let added = |contents: &str| {
            Ok(vec![Hunk::Add {
                path: "a".to_string(),
                contents: contents.to_string(),
            }])
        };
        assert_eq!(parse_body("*** Add File: a\n+a\n\n+b\n"), added("a\n\nb"));
        assert_eq!(
            parse("cat <<'EOF'\n*** Begin Patch\n*** Add File: a\n+a\n*** End Patch\nEOF"),
            added("a")
        );
        for (input, body) in [
            ("<<A\nx\nA", Some("x")),
            ("cat\n<<\"A \n\n x\nA\nA", Some(" x\nA")),
            ("<<A\n\nA", Some("")),
            ("<<A\nA", None),
            ("cat<<A\nx\nA", None),
            ("<<A\nx\nBA", None),
            ("<<A x\nA", None),
            ("<<\nx\n", None),
        ] {
            assert_eq!(heredoc_body(input), body, "{input:?}");
        }
    }

    #[test]
    fn explains_why_it_rejects_a_patch() {
        let markers = "Invalid patch format: missing Begin/End markers";
        assert_eq!(parse("not a patch"), Err(markers));
        assert_eq!(parse("*** End Patch\n*** Begin Patch"), Err(markers));
        assert_eq!(parse_body(""), Err("patch rejected: empty patch"));
        assert_eq!(
            parse_body("*** Add File: a\nunprefixed"),
            Err("Invalid add line: expected + prefix")
        );
        for body in ["*** Update File: a\n@@\nunprefixed", "*** Update File: a"] {
            assert_eq!(
                parse_body(body),
                Err("Invalid update chunk: expected prefixed lines")
            );
        }
    }
}
