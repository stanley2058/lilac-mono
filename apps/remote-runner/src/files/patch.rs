//! Applies a patch to several files. Every hunk is checked against the files, and against what the
//! hunks before it leave, before the first file changes.

use std::collections::{HashMap, HashSet};
use std::path::Path;

use serde::{Deserialize, Serialize};

use super::Reply;
use super::fsops::{canonicalize_as_far_as_exists, read_text, stat, unlink, write_text};
use super::patch_text::{Hunk, UpdateChunk, parse};
use super::paths::{basename, dirname, is_absolute, relative, resolve};
use super::text::{LineEndings, js_trim, js_trim_end};
use crate::context::OperationContext;
use crate::errors::FsError;

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ParsePatchRequest {
    patch_text: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApplyPatchRequest {
    patch_text: String,
    /// Absolute.
    base_dir: String,
    /// Absolute. Empty when the caller may change every file.
    deny_paths: Vec<String>,
}

#[derive(Debug, Serialize)]
#[serde(tag = "status", rename_all = "snake_case")]
enum ParseResult<'a> {
    Parsed { hunks: Vec<HunkSummary<'a>> },
    Rejected { message: &'a str },
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct HunkSummary<'a> {
    #[serde(rename = "type")]
    kind: &'static str,
    path: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    move_path: Option<&'a str>,
}

impl<'a> From<&'a Hunk> for HunkSummary<'a> {
    fn from(hunk: &'a Hunk) -> Self {
        let (kind, path, move_path) = match hunk {
            Hunk::Add { path, .. } => ("add", path, None),
            Hunk::Delete { path } => ("delete", path, None),
            Hunk::Update {
                path, move_path, ..
            } => ("update", path, move_path.as_deref()),
        };
        Self {
            kind,
            path,
            move_path,
        }
    }
}

#[derive(Debug, Serialize)]
#[serde(tag = "status", rename_all = "snake_case")]
enum PatchResult {
    Applied {
        output: String,
    },
    Failed {
        #[serde(flatten)]
        failure: PatchFailure,
    },
}

#[derive(Debug, PartialEq, Serialize)]
pub struct PatchFailure {
    kind: FailureKind,
    /// What the patch was doing when the operating system refused.
    #[serde(skip_serializing_if = "Option::is_none")]
    operation: Option<String>,
    message: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
enum FailureKind {
    Rejected,
    Operation,
    Cancelled,
    ContentMismatch,
    AccessDenied,
    DirectoryDeleteDenied,
    SpecialFileDeleteDenied,
}

impl PatchFailure {
    fn new(kind: FailureKind, message: impl Into<String>) -> Self {
        Self {
            kind,
            operation: None,
            message: message.into(),
        }
    }

    fn mismatch(message: impl Into<String>) -> Self {
        Self::new(FailureKind::ContentMismatch, message)
    }

    fn cancelled() -> Self {
        Self::new(FailureKind::Cancelled, "patch was cancelled")
    }

    fn operation(operation: &str, error: FsError) -> Self {
        Self {
            kind: FailureKind::Operation,
            operation: Some(operation.to_string()),
            message: error.message,
        }
    }

    fn naming_earlier_changes(mut self, stopped: &str, changes: &[String]) -> Self {
        if !changes.is_empty() {
            self.message = format!(
                "{}\nThe patch stopped {stopped}. It has already changed these files:\n{}",
                self.message,
                changes.join("\n")
            );
        }
        self
    }
}

pub fn parse_patch(request: &ParsePatchRequest) -> Result<Reply, FsError> {
    match parse(&request.patch_text) {
        Ok(hunks) => Reply::json(&ParseResult::Parsed {
            hunks: hunks.iter().map(HunkSummary::from).collect(),
        }),
        Err(message) => Reply::json(&ParseResult::Rejected { message }),
    }
}

pub fn apply_patch(
    request: &ApplyPatchRequest,
    context: &OperationContext,
) -> Result<Reply, FsError> {
    Reply::json(&match apply(request, context) {
        Ok(output) => PatchResult::Applied { output },
        Err(failure) => PatchResult::Failed { failure },
    })
}

fn apply(request: &ApplyPatchRequest, context: &OperationContext) -> Result<String, PatchFailure> {
    let hunks = parse(&request.patch_text)
        .map_err(|message| PatchFailure::new(FailureKind::Rejected, message))?;
    check_cancelled(context)?;
    let mut plan = Plan {
        context,
        base_dir: resolve("/", &request.base_dir),
        denied: denied_paths(&request.deny_paths)?,
        contents: HashMap::new(),
        removed_link_targets: HashSet::new(),
        steps: Vec::new(),
        summary: Vec::new(),
    };
    for hunk in &hunks {
        check_cancelled(context)?;
        plan.add_hunk(hunk)?;
    }
    run_steps(&plan.steps, context)?;
    if plan.summary.is_empty() {
        return Ok("No files were modified.".to_string());
    }
    Ok(format!(
        "Success. Updated the following files:\n{}",
        plan.summary.join("\n")
    ))
}

fn check_cancelled(context: &OperationContext) -> Result<(), PatchFailure> {
    if context.is_cancelled() {
        return Err(PatchFailure::cancelled());
    }
    Ok(())
}

fn denied_paths(configured: &[String]) -> Result<Vec<String>, PatchFailure> {
    let mut denied = Vec::new();
    for path in configured {
        let resolved = resolve("/", path);
        let canonical = canonicalize(&resolved)?;
        if canonical != resolved {
            denied.push(canonical);
        }
        denied.push(resolved);
    }
    Ok(denied)
}

fn canonicalize(path: &str) -> Result<String, PatchFailure> {
    canonicalize_as_far_as_exists(path)
        .map_err(|error| PatchFailure::operation(&format!("canonicalizing {path}"), error))
}

enum Action {
    Write { path: String, content: String },
    Remove { path: String },
}

struct Step {
    action: Action,
    operation: String,
    /// Names the change in the error of a later step.
    change: String,
}

/// Hunks can name one file through different symlinks, and can delete a symlink without its target.
struct FileKeys {
    entry: String,
    content: String,
}

struct Plan<'a> {
    context: &'a OperationContext,
    base_dir: String,
    denied: Vec<String>,
    /// What the hunks so far leave in each file, or `None` where they leave none.
    contents: HashMap<String, Option<String>>,
    /// The files that the deleted or moved symlinks led to.
    removed_link_targets: HashSet<String>,
    steps: Vec<Step>,
    summary: Vec<String>,
}

impl Plan<'_> {
    fn add_hunk(&mut self, hunk: &Hunk) -> Result<(), PatchFailure> {
        match hunk {
            Hunk::Add { path, contents } => self.plan_add(path, contents),
            Hunk::Delete { path } => self.plan_delete(path),
            Hunk::Update {
                path,
                move_path,
                chunks,
            } => self.plan_update(path, move_path.as_deref(), chunks),
        }
    }

    fn plan_add(&mut self, path: &str, contents: &str) -> Result<(), PatchFailure> {
        let target = self.resolve(path);
        self.check_allowed(&target)?;
        let change = format!("A {}", self.display_path(&target));
        let ends_line = contents.is_empty() || contents.ends_with('\n');
        let content = format!("{contents}{}", if ends_line { "" } else { "\n" });
        self.plan_write(target, content, change)
    }

    fn plan_delete(&mut self, path: &str) -> Result<(), PatchFailure> {
        let target = self.resolve(path);
        self.check_allowed(&target)?;
        let keys = self.file_keys(&target);
        if !self.contents.contains_key(&keys.content) {
            self.check_deletable(path, &target)?;
        }
        let change = format!("D {}", self.display_path(&target));
        self.mark_removed(keys);
        self.steps.push(Step {
            operation: format!("removing {target}"),
            action: Action::Remove { path: target },
            change: change.clone(),
        });
        self.summary.push(change);
        Ok(())
    }

    fn plan_update(
        &mut self,
        path: &str,
        move_path: Option<&str>,
        chunks: &[UpdateChunk],
    ) -> Result<(), PatchFailure> {
        let source = self.resolve(path);
        let target = move_path
            .filter(|path| !path.is_empty())
            .map_or_else(|| source.clone(), |path| self.resolve(path));
        self.check_allowed(&source)?;
        self.check_allowed(&target)?;

        let keys = self.editable_file_keys(&source)?;
        let original = self.planned_text(&source, &keys)?;
        let updated = update_content(&original, &source, chunks)?;
        let change = format!("M {}", self.display_path(&target));
        let moved = target != source;
        self.plan_write(target, updated, change)?;
        if !moved {
            return Ok(());
        }
        self.mark_removed(keys);
        self.steps.push(Step {
            operation: format!("removing moved source {source}"),
            change: format!("D {}", self.display_path(&source)),
            action: Action::Remove { path: source },
        });
        Ok(())
    }

    fn plan_write(
        &mut self,
        target: String,
        content: String,
        change: String,
    ) -> Result<(), PatchFailure> {
        let keys = self.editable_file_keys(&target)?;
        self.contents.insert(keys.content, Some(content.clone()));
        self.steps.push(Step {
            operation: format!("writing {target}"),
            action: Action::Write {
                path: target,
                content,
            },
            change: change.clone(),
        });
        self.summary.push(change);
        Ok(())
    }

    fn planned_text(&self, path: &str, keys: &FileKeys) -> Result<String, PatchFailure> {
        match self.contents.get(&keys.content) {
            Some(Some(planned)) => Ok(planned.clone()),
            Some(None) => Err(PatchFailure::mismatch(format!(
                "Failed to update {path}: an earlier hunk of this patch deletes or moves it"
            ))),
            None => read_text(path).map_err(|error| {
                if self.context.is_cancelled() {
                    return PatchFailure::cancelled();
                }
                PatchFailure::operation(&format!("reading {path}"), error)
            }),
        }
    }

    fn resolve(&self, path: &str) -> String {
        if is_absolute(path) {
            return path.to_string();
        }
        resolve(&self.base_dir, path)
    }

    fn display_path(&self, resolved: &str) -> String {
        let relative = relative(&self.base_dir, resolved);
        if relative.is_empty() {
            return basename(resolved).to_string();
        }
        if relative.starts_with("..") {
            return resolved.to_string();
        }
        relative
    }

    fn denies(&self, path: &str) -> bool {
        self.denied.iter().any(|denied| {
            let relative = relative(denied, path);
            relative != ".." && !relative.starts_with("../")
        })
    }

    fn check_allowed(&self, path: &str) -> Result<(), PatchFailure> {
        if self.denied.is_empty() {
            return Ok(());
        }
        if !self.denies(path) && !self.denies(&canonicalize(path)?) {
            return Ok(());
        }
        Err(PatchFailure::new(
            FailureKind::AccessDenied,
            format!("Access denied: '{path}' is blocked for patch"),
        ))
    }

    fn check_deletable(&self, path: &str, target: &str) -> Result<(), PatchFailure> {
        let inspected = stat(target);
        if inspected.is_err() && self.context.is_cancelled() {
            return Err(PatchFailure::cancelled());
        }
        match inspected.map(|stats| stats.kind) {
            Ok("file") | Err(_) => Ok(()),
            Ok("directory") => Err(PatchFailure::new(
                FailureKind::DirectoryDeleteDenied,
                format!("Refusing to delete directory: {path}"),
            )),
            Ok(_) => Err(PatchFailure::new(
                FailureKind::SpecialFileDeleteDenied,
                format!("Refusing to delete a path that is not a regular file: {path}"),
            )),
        }
    }

    fn file_keys(&self, path: &str) -> FileKeys {
        // Reading or writing the file reports why its path does not resolve.
        let canonicalize =
            |path: &str| canonicalize_as_far_as_exists(path).unwrap_or_else(|_| path.to_string());
        let entry = resolve(&canonicalize(&dirname(path)), basename(path));
        let content = if self.contents.contains_key(&entry) {
            entry.clone()
        } else {
            canonicalize(path)
        };
        FileKeys { entry, content }
    }

    /// Nothing tells which links a link leads through, so any removed link to its file counts.
    fn editable_file_keys(&self, path: &str) -> Result<FileKeys, PatchFailure> {
        let keys = self.file_keys(path);
        let is_link = keys.content != keys.entry;
        if is_link && self.removed_link_targets.contains(&keys.content) {
            return Err(PatchFailure::mismatch(format!(
                "Failed to update {path}: it is a link, and an earlier hunk of this patch deletes \
                 or moves another link to the same file"
            )));
        }
        Ok(keys)
    }

    fn mark_removed(&mut self, keys: FileKeys) {
        if keys.content != keys.entry {
            self.removed_link_targets.insert(keys.content);
        }
        self.contents.insert(keys.entry, None);
    }
}

fn run_steps<'a>(
    steps: impl IntoIterator<Item = &'a Step>,
    context: &OperationContext,
) -> Result<(), PatchFailure> {
    let mut changes = Vec::new();
    for step in steps {
        let Ok(permit) = context.start_write() else {
            let stopped = format!("before {}", step.operation);
            return Err(PatchFailure::cancelled().naming_earlier_changes(&stopped, &changes));
        };
        let done = match &step.action {
            Action::Write { path, content } => write_text(Path::new(path), content, true),
            Action::Remove { path } => remove_if_present(Path::new(path)),
        };
        drop(permit);
        if let Err(error) = done {
            let failure = if context.is_cancelled() {
                PatchFailure::cancelled()
            } else {
                PatchFailure::operation(&step.operation, error)
            };
            let stopped = format!("while {}", step.operation);
            return Err(failure.naming_earlier_changes(&stopped, &changes));
        }
        changes.push(step.change.clone());
    }
    Ok(())
}

fn remove_if_present(path: &Path) -> Result<(), FsError> {
    match unlink(path) {
        Err(error) if error.code != "ENOENT" => Err(error),
        _ => Ok(()),
    }
}

fn normalize_punctuation(text: &str) -> String {
    let mut normalized = String::with_capacity(text.len());
    for character in text.chars() {
        match character {
            '\u{2018}'..='\u{201b}' => normalized.push('\''),
            '\u{201c}'..='\u{201f}' => normalized.push('"'),
            '\u{2010}'..='\u{2015}' => normalized.push('-'),
            '\u{2026}' => normalized.push_str("..."),
            '\u{a0}' => normalized.push(' '),
            _ => normalized.push(character),
        }
    }
    normalized
}

fn find_lines(
    lines: &[&str],
    pattern: &[&str],
    start: usize,
    at_end_first: bool,
    same: impl Fn(&str, &str) -> bool,
) -> Option<usize> {
    let last = lines.len().checked_sub(pattern.len())?;
    let matches_at = |position: usize| {
        lines[position..]
            .iter()
            .zip(pattern)
            .all(|(line, expected)| same(line, expected))
    };
    if at_end_first && last >= start && matches_at(last) {
        return Some(last);
    }
    (start..=last).find(|position| matches_at(*position))
}

/// Looks for an exact match first, then ignores more and more differences.
fn seek_lines(lines: &[&str], pattern: &[&str], start: usize, at_end_first: bool) -> Option<usize> {
    if pattern.is_empty() {
        return None;
    }
    let seek = |same: fn(&str, &str) -> bool| find_lines(lines, pattern, start, at_end_first, same);
    seek(|a, b| a == b)
        .or_else(|| seek(|a, b| js_trim_end(a) == js_trim_end(b)))
        .or_else(|| seek(|a, b| js_trim(a) == js_trim(b)))
        .or_else(|| {
            seek(|a, b| normalize_punctuation(js_trim(a)) == normalize_punctuation(js_trim(b)))
        })
}

struct Replacement<'a> {
    start: usize,
    count: usize,
    lines: Vec<&'a str>,
}

/// Lines that the chunk keeps stay out of the replacement, so that they keep their exact text.
fn changed_part<'a>(found: usize, old: &[&str], new: &[&'a str]) -> Replacement<'a> {
    let prefix = old.iter().zip(new).take_while(|(a, b)| a == b).count();
    let suffix = old[prefix..]
        .iter()
        .rev()
        .zip(new[prefix..].iter().rev())
        .take_while(|(a, b)| a == b)
        .count();
    Replacement {
        start: found + prefix,
        count: old.len() - prefix - suffix,
        lines: new[prefix..new.len() - suffix].to_vec(),
    }
}

fn find_replacements<'a>(
    lines: &[&str],
    path: &str,
    chunks: &'a [UpdateChunk],
) -> Result<Vec<Replacement<'a>>, PatchFailure> {
    let mut replacements = Vec::new();
    let mut position = 0;
    for chunk in chunks {
        if let Some(context) = &chunk.change_context {
            let Some(found) = seek_lines(lines, &[context], position, false) else {
                return Err(PatchFailure::mismatch(format!(
                    "Failed to find context '{context}' in {path}"
                )));
            };
            position = found + 1;
        }
        let mut old: Vec<&str> = chunk.old_lines.iter().map(String::as_str).collect();
        let mut new: Vec<&str> = chunk.new_lines.iter().map(String::as_str).collect();
        if old.is_empty() {
            let ends_blank = lines.last().is_some_and(|line| line.is_empty());
            replacements.push(Replacement {
                start: lines.len() - usize::from(ends_blank),
                count: 0,
                lines: new,
            });
            continue;
        }
        let mut found = seek_lines(lines, &old, position, chunk.is_end_of_file);
        if found.is_none() && old.last() == Some(&"") {
            old.pop();
            if new.last() == Some(&"") {
                new.pop();
            }
            found = seek_lines(lines, &old, position, chunk.is_end_of_file);
        }
        let Some(found) = found else {
            return Err(PatchFailure::mismatch(format!(
                "Failed to find expected lines in {path}:\n{}",
                chunk.old_lines.join("\n")
            )));
        };
        position = found + old.len();
        replacements.push(changed_part(found, &old, &new));
    }
    replacements.sort_by_key(|replacement| replacement.start);
    Ok(replacements)
}

fn update_content(
    original: &str,
    path: &str,
    chunks: &[UpdateChunk],
) -> Result<String, PatchFailure> {
    let (mut endings, text) = LineEndings::split_from(original);
    let mut lines: Vec<&str> = text.split('\n').collect();
    if lines.last() == Some(&"") {
        lines.pop();
    }
    let replacements = find_replacements(&lines, path, chunks)?;
    for replacement in replacements.iter().rev() {
        let Replacement {
            start,
            count,
            lines: inserted,
        } = replacement;
        endings.splice(&mut lines, *start, *count, inserted.iter().copied());
    }
    if lines.last() != Some(&"") {
        lines.push("");
    }
    Ok(endings.join(&lines))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::context::test_context;

    fn updated(original: &str, body: &str) -> Result<String, String> {
        let patch = format!("*** Begin Patch\n*** Update File: a\n{body}\n*** End Patch");
        let hunks = parse(&patch).unwrap();
        let [Hunk::Update { chunks, .. }] = hunks.as_slice() else {
            panic!("expected one update");
        };
        update_content(original, "/a", chunks).map_err(|failure| failure.message)
    }

    #[test]
    fn keeps_each_line_ending_and_inserts_the_most_common_one() {
        let cases = [
            ("one\r\ntwo\r\n", "@@\n-two\n+new", "one\r\nnew\r\n"),
            ("a\r\nb\nc\r\nd\n", "@@\n-d\n+D", "a\r\nb\nc\r\nD\n"),
            ("a\r\nb\nc\r\n", "@@\n a\n+x\n b", "a\r\nx\r\nb\nc\r\n"),
            ("a", "@@\n-a\n+b", "b\n"),
            ("", "@@\n+x", "x\n"),
        ];
        for (original, body, expected) in cases {
            assert_eq!(updated(original, body).as_deref(), Ok(expected), "{body:?}");
        }
    }

    #[test]
    fn finds_lines_by_context_end_and_looser_comparisons() {
        let cases = [
            ("x\na\ny\na\n", "@@ y\n-a\n+b", "x\na\ny\nb\n"),
            ("a\nx\na\n", "@@\n-a\n+b\n*** End of File", "a\nx\nb\n"),
            ("a  \n", "@@\n-a\n+b", "b\n"),
            ("\ta\n", "@@\n-a\n+b", "b\n"),
            (
                "\u{201c}q\u{201d}\u{a0}\u{2014}\u{2026}\n",
                "@@\n-\"q\" -...\n+b",
                "b\n",
            ),
            // The patch has a blank last line that the file lacks.
            ("a\n", "@@\n-a\n-\n+b\n+", "b\n"),
        ];
        for (original, body, expected) in cases {
            assert_eq!(updated(original, body).as_deref(), Ok(expected), "{body:?}");
        }
    }

    #[test]
    fn keeps_the_text_of_lines_that_the_chunk_does_not_change() {
        assert_eq!(
            updated("a  \nb\n", "@@\n a\n-b\n+c").as_deref(),
            Ok("a  \nc\n")
        );
    }

    #[test]
    fn names_what_it_cannot_find() {
        assert_eq!(
            updated("a\n", "@@\n-b\n-c\n+d").unwrap_err(),
            "Failed to find expected lines in /a:\nb\nc"
        );
        assert_eq!(
            updated("a\n", "@@ fn x\n-a\n+b").unwrap_err(),
            "Failed to find context 'fn x' in /a"
        );
    }

    #[test]
    fn names_the_files_that_changed_before_a_cancellation() {
        let root = std::env::temp_dir().join(format!("lilac-patch-cancel-{}", std::process::id()));
        let file = |name: &str| root.join(name).to_string_lossy().into_owned();
        let steps = ["first", "later"].map(|name| Step {
            action: Action::Write {
                path: file(name),
                content: name.to_string(),
            },
            operation: format!("writing {name}"),
            change: format!("A {name}"),
        });
        let context = test_context();
        let cancels_between = steps.iter().enumerate().map(|(index, step)| {
            if index == 1 {
                context.cancel();
            }
            step
        });
        let failure = run_steps(cancels_between, &context).unwrap_err();
        assert_eq!(failure.kind, FailureKind::Cancelled);
        assert_eq!(
            failure.message,
            "patch was cancelled\nThe patch stopped before writing later. It has already changed \
             these files:\nA first"
        );
        assert!(root.join("first").exists());
        assert!(!root.join("later").exists());
        std::fs::remove_dir_all(root).unwrap();
    }
}
