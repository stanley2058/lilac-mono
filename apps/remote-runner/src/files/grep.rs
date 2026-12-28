//! Text search with ripgrep's own crates. Core first ran `rg --json`, and this keeps its results.

use std::collections::BTreeMap;
use std::fs::File;
use std::io::{self, Read};
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use grep_matcher::Matcher;
use grep_regex::{RegexMatcher, RegexMatcherBuilder};
use grep_searcher::{BinaryDetection, Searcher, SearcherBuilder, Sink, SinkMatch};
use ignore::overrides::OverrideBuilder;
use ignore::types::TypesBuilder;
use ignore::{WalkBuilder, WalkState};
use serde::{Deserialize, Serialize};

use super::Reply;
use super::access::{DenyList, Target};
use super::fsops::{lexical_resolve, open_for_reading, path_text, read_text, sha256_hex, stat};
use super::hashline::{HASHLINE_MAX_LINE_CHARS, HashlineWarning, format_line};
use super::search_paths::{can_enter, compare_utf16, deny_patterns, utf16_length};
use crate::context::OperationContext;
use crate::errors::FsError;

const ABORTED: &str = "The operation was aborted";
/// Each match of a line repeats part of it, so a longer record is left out and the result is
/// reported as truncated. It counts the bytes that `rg --json` would print.
const MAX_RECORD_BYTES: usize = 1024 * 1024;
const MAX_MATCH_TEXT_CHARS: usize = 512;
/// ripgrep maps a single file into memory, which decides how it treats binary data. Mapping would
/// let a file that shrinks end the whole session, so it is read instead, up to this size.
const MAX_FILE_IN_MEMORY_BYTES: u64 = 256 * 1024 * 1024;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum GrepMode {
    Default,
    Detailed,
    Hashline,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GrepRequest {
    #[serde(flatten)]
    pub target: Target,
    /// The path to report for the matches of a single file.
    pub reported_path: String,
    pub pattern: String,
    #[serde(default)]
    pub regex: bool,
    pub max_results: u64,
    #[serde(default)]
    pub file_extensions: Vec<String>,
    pub mode: GrepMode,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GrepTextRequest {
    pub reported_path: String,
    pub pattern: String,
    #[serde(default)]
    pub regex: bool,
    pub max_matches: u64,
}

#[derive(Debug, Clone, Serialize)]
struct Submatch {
    #[serde(rename = "match")]
    text: String,
    start: usize,
    end: usize,
}

#[derive(Debug, Clone, Serialize)]
struct GrepMatch {
    file: String,
    line: u64,
    column: usize,
    text: String,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    submatches: Vec<Submatch>,
}

#[derive(Debug, Default, Serialize)]
struct GrepOutput {
    matches: Vec<GrepMatch>,
    truncated: bool,
}

#[derive(Serialize)]
struct PlainMatch {
    file: String,
    line: u64,
    text: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct HashlineMatch {
    file: String,
    resolved_path: String,
    file_hash: String,
    line: u64,
    text: String,
}

#[derive(Serialize)]
#[serde(untagged)]
enum Matches {
    Plain(Vec<PlainMatch>),
    Detailed(Vec<GrepMatch>),
    Hashline(Vec<HashlineMatch>),
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct GrepResult {
    mode: GrepMode,
    truncated: bool,
    results: Matches,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    warnings: Vec<HashlineWarning>,
    #[serde(skip_serializing_if = "Option::is_none")]
    degraded_from_hashline: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<String>,
}

impl GrepResult {
    fn found(mode: GrepMode, truncated: bool, results: Matches) -> Self {
        Self {
            mode,
            truncated,
            results,
            warnings: Vec::new(),
            degraded_from_hashline: None,
            error: None,
        }
    }

    fn failed(mode: GrepMode, message: String) -> Self {
        Self {
            error: Some(message),
            ..Self::found(mode, false, Matches::Plain(Vec::new()))
        }
    }
}

/// `file_hashes` is what Core remembers as read. Its keys are absolute paths.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct GrepReply {
    result: GrepResult,
    file_hashes: BTreeMap<String, String>,
}

/// A file or directory that passed the access checks.
struct Scope {
    canonical: PathBuf,
    is_file: bool,
}

pub fn grep(request: &GrepRequest, context: &OperationContext) -> Result<Reply, FsError> {
    let mut file_hashes = BTreeMap::new();
    let result = search_target(request, context, &mut file_hashes)
        .unwrap_or_else(|message| GrepResult::failed(request.mode, message));
    Reply::json(&GrepReply {
        result,
        file_hashes,
    })
}

fn search_target(
    request: &GrepRequest,
    context: &OperationContext,
    file_hashes: &mut BTreeMap<String, String>,
) -> Result<GrepResult, String> {
    let scope = resolve_scope(&request.target)?;
    let mut found = if scope.is_file {
        search_file(request, &scope.canonical, context)?
    } else {
        search_directory(request, &scope.canonical, context)?
    };
    if scope.is_file && !has_selected_extension(&scope.canonical, &request.file_extensions) {
        found = GrepOutput::default();
    }
    match request.mode {
        GrepMode::Hashline => hashline_result(request, &scope, found, file_hashes),
        mode => Ok(shown_result(mode, found)),
    }
}

fn resolve_scope(target: &Target) -> Result<Scope, String> {
    let canonical = target
        .resolve_existing("grep")
        .map_err(|error| error.message)?;
    let kind = stat(&canonical).map_err(|error| error.message)?.kind;
    if kind != "directory" && kind != "file" {
        return Err(format!(
            "Grep target '{}' must be a regular file or directory",
            target.path
        ));
    }
    Ok(Scope {
        canonical,
        is_file: kind == "file",
    })
}

fn has_selected_extension(path: &Path, extensions: &[String]) -> bool {
    let path = path_text(path);
    extensions.is_empty()
        || extensions
            .iter()
            .any(|extension| path.ends_with(&format!(".{}", without_dot(extension))))
}

fn without_dot(extension: &str) -> &str {
    extension.strip_prefix('.').unwrap_or(extension)
}

fn shown_result(mode: GrepMode, found: GrepOutput) -> GrepResult {
    let mut truncated = found.truncated;
    let shown: Vec<GrepMatch> = found
        .matches
        .into_iter()
        .map(|entry| cut_long_match(entry, &mut truncated))
        .collect();
    let results = match mode {
        GrepMode::Detailed => Matches::Detailed(shown),
        _ => Matches::Plain(
            shown
                .into_iter()
                .map(
                    |GrepMatch {
                         file, line, text, ..
                     }| PlainMatch { file, line, text },
                )
                .collect(),
        ),
    };
    GrepResult::found(mode, truncated, results)
}

/// Shows only the start of a long line, so that one match does not take the room of all others.
fn cut_long_match(entry: GrepMatch, was_cut: &mut bool) -> GrepMatch {
    let Some(end) = utf16_cut(&entry.text, MAX_MATCH_TEXT_CHARS) else {
        return entry;
    };
    *was_cut = true;
    GrepMatch {
        text: format!("{}...[truncated]", &entry.text[..end]),
        submatches: entry
            .submatches
            .into_iter()
            .filter(|submatch| submatch.end <= end)
            .collect(),
        ..entry
    }
}

/// The byte index after `limit` UTF-16 units, or `None` when the text is not longer than that.
fn utf16_cut(text: &str, limit: usize) -> Option<usize> {
    if text.len() <= limit {
        return None;
    }
    let mut units = 0;
    text.char_indices().find_map(|(index, character)| {
        units += character.len_utf16();
        (units > limit).then_some(index)
    })
}

fn hashline_result(
    request: &GrepRequest,
    scope: &Scope,
    found: GrepOutput,
    file_hashes: &mut BTreeMap<String, String>,
) -> Result<GrepResult, String> {
    let resolve = |file: &str| {
        if scope.is_file {
            return path_text(&scope.canonical);
        }
        path_text(&lexical_resolve(
            &Path::new(&request.target.path).join(file),
        ))
    };
    let mut hashes: BTreeMap<String, String> = BTreeMap::new();
    let mut warnings = Vec::new();
    let mut results = Vec::new();
    for entry in &found.matches {
        let text = without_line_ending(&entry.text);
        let length = utf16_length(text);
        if length > HASHLINE_MAX_LINE_CHARS {
            warnings.push(HashlineWarning::new(entry.line, length as u64));
            continue;
        }
        let resolved_path = resolve(&entry.file);
        let file_hash = match hashes.get(&resolved_path) {
            Some(hash) => hash.clone(),
            None => hash_text_file(&resolved_path)?,
        };
        hashes.insert(resolved_path.clone(), file_hash.clone());
        results.push(HashlineMatch {
            file: entry.file.clone(),
            resolved_path,
            file_hash,
            line: entry.line,
            text: format_line(entry.line, text),
        });
    }
    if scope.is_file
        && let Some(hash) = hashes.values().next().cloned()
    {
        // The target can be a symlink to the file that was searched.
        hashes.insert(request.target.path.clone(), hash);
    }
    *file_hashes = hashes;
    if warnings.is_empty() {
        let results = Matches::Hashline(results);
        return Ok(GrepResult::found(
            GrepMode::Hashline,
            found.truncated,
            results,
        ));
    }
    Ok(GrepResult {
        warnings,
        degraded_from_hashline: Some(true),
        ..shown_result(GrepMode::Default, found)
    })
}

fn hash_text_file(path: &str) -> Result<String, String> {
    let text = read_text(path).map_err(|error| {
        let hint = if error.code == "EILSEQ" {
            " Use mode='default' to search it."
        } else {
            ""
        };
        format!("{}{hint}", error.message)
    })?;
    Ok(sha256_hex(text.as_bytes()))
}

fn without_line_ending(text: &str) -> &str {
    match text.strip_suffix('\n') {
        Some(line) => line.strip_suffix('\r').unwrap_or(line),
        None => text,
    }
}

pub fn grep_text(request: &GrepTextRequest, context: &OperationContext) -> Result<Reply, FsError> {
    let failed = |message| FsError::other("EGREP", message);
    let limit = request.max_matches.max(1);
    let matcher = build_matcher(&request.pattern, request.regex).map_err(failed)?;
    let mut collector = Collector::new(&matcher, "<stdin>", limit, context);
    build_searcher(limit, BinaryDetection::convert(0))
        .search_reader(&matcher, context.input.clone(), &mut collector)
        .map_err(|error| failed(rg_failure(&format!("<stdin>: {error}"))))?;
    context.check_cancelled()?;
    let mut found = collector.into_output(limit);
    for entry in &mut found.matches {
        entry.file.clone_from(&request.reported_path);
    }
    Reply::json(&found)
}

/// What `rg` prints when it fails, which Core shows to the model.
fn rg_failure(message: &str) -> String {
    format!("rg exited with code 2: rg: {message}\n")
}

fn build_matcher(pattern: &str, regex: bool) -> Result<RegexMatcher, String> {
    if pattern.contains('\0') {
        return Err("The pattern must not contain a null byte".to_string());
    }
    RegexMatcherBuilder::new()
        .multi_line(true)
        .unicode(true)
        .octal(false)
        .fixed_strings(!regex)
        .line_terminator(Some(b'\n'))
        .dot_matches_new_line(false)
        .ban_byte(Some(0))
        .build_many(&[pattern])
        .map_err(|error| rg_failure(&with_advice(error.to_string())))
}

/// ripgrep's own advice, which names its flags.
fn with_advice(message: String) -> String {
    let advice = if message.contains("the literal") && message.contains("not allowed") {
        "Consider enabling multiline mode with the --multiline flag (or -U for short).\n\
         When multiline mode is enabled, new line characters can be matched."
    } else if message.contains("pattern contains \"\\0\"") {
        "Consider enabling text mode with the --text flag (or -a for short). Otherwise,\n\
         binary detection is enabled and matching a NUL byte is impossible."
    } else if message.contains("backreferences") || message.contains("look-around") {
        "Consider enabling PCRE2 with the --pcre2 flag, which can handle backreferences\n\
         and look-around."
    } else {
        return message;
    };
    format!("{message}\n\n{advice}")
}

fn build_searcher(limit: u64, binary: BinaryDetection) -> Searcher {
    SearcherBuilder::new()
        .line_number(true)
        .max_matches(Some(limit.saturating_add(1)))
        .binary_detection(binary)
        .build()
}

/// Selects file names. A positive override would bring back files that ignore rules exclude.
fn selected_types(extensions: &[String]) -> Result<ignore::types::Types, String> {
    let invalid = |error: ignore::Error| rg_failure(&error.to_string());
    let mut types = TypesBuilder::new();
    for extension in extensions {
        types
            .add_def(&format!("selected:**/*.{}", without_dot(extension)))
            .map_err(invalid)?;
    }
    if !extensions.is_empty() {
        types.select("selected");
    }
    types.build().map_err(invalid)
}

fn search_file(
    request: &GrepRequest,
    path: &Path,
    context: &OperationContext,
) -> Result<GrepOutput, String> {
    let limit = request.max_results.max(1);
    selected_types(&request.file_extensions)?;
    let matcher = build_matcher(&request.pattern, request.regex)?;
    let name = path
        .file_name()
        .map(|name| name.to_string_lossy().into_owned())
        .unwrap_or_default();
    let failed = |message: String| rg_failure(&format!("{name}: {message}"));
    let mut collector = Collector::new(&matcher, &name, limit, context);
    let file = open_for_reading(path).map_err(|_| failed(open_failure(path)))?;
    let size = file.metadata().map_or(0, |metadata| metadata.len());
    let mut reader = CancellableReader { file, context };
    let searched = if (1..=MAX_FILE_IN_MEMORY_BYTES).contains(&size) {
        let mut bytes = Vec::with_capacity(size as usize);
        reader.read_to_end(&mut bytes).and_then(|_| {
            build_searcher(limit, BinaryDetection::convert(0)).search_slice(
                &matcher,
                &bytes,
                &mut collector,
            )
        })
    } else {
        // Converting NUL bytes in a stream turns them into line ends, which shifts the line numbers.
        build_searcher(limit, BinaryDetection::none()).search_reader(
            &matcher,
            reader,
            &mut collector,
        )
    };
    if context.is_cancelled() {
        return Err(ABORTED.to_string());
    }
    searched.map_err(|error| failed(error.to_string()))?;
    let mut found = collector.into_output(limit);
    for entry in &mut found.matches {
        entry.file.clone_from(&request.reported_path);
    }
    Ok(found)
}

/// The operating system's own words, as `rg` reports them.
fn open_failure(path: &Path) -> String {
    File::open(path).map_or_else(
        |error| error.to_string(),
        |_| String::from("cannot be read"),
    )
}

#[derive(Default)]
struct DirectorySearch {
    output: GrepOutput,
    failure: Option<String>,
}

fn search_directory(
    request: &GrepRequest,
    root: &Path,
    context: &OperationContext,
) -> Result<GrepOutput, String> {
    if !can_enter(root) {
        return Err(String::from("EACCES: permission denied, posix_spawn 'rg'"));
    }
    let limit = request.max_results.max(1);
    let types = selected_types(&request.file_extensions)?;
    let invalid = |error: ignore::Error| rg_failure(&error.to_string());
    let mut overrides = OverrideBuilder::new(root);
    overrides.add("!.git").map_err(invalid)?;
    if !request.target.dangerously_allow {
        let denied = DenyList::new(&request.target.deny_paths);
        for pattern in deny_patterns(&path_text(root), denied.paths()) {
            overrides.add(&format!("!{pattern}")).map_err(invalid)?;
            overrides.add(&format!("!{pattern}/**")).map_err(invalid)?;
        }
    }
    let overrides = overrides.build().map_err(invalid)?;
    let matcher = build_matcher(&request.pattern, request.regex)?;

    let shared = Mutex::new(DirectorySearch::default());
    let lock = || {
        shared
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    };
    WalkBuilder::new(root)
        .hidden(false)
        .require_git(false)
        .add_custom_ignore_filename(".rgignore")
        .current_dir(root)
        .overrides(overrides)
        .types(types)
        .threads(0)
        .build_parallel()
        .run(|| {
            let matcher = matcher.clone();
            let mut searcher = build_searcher(limit, BinaryDetection::quit(0));
            Box::new(move |entry| {
                if context.is_cancelled() {
                    return WalkState::Quit;
                }
                let entry = match entry {
                    Ok(entry) => entry,
                    Err(error) => {
                        let Some(message) = failure_at(&error, root) else {
                            return WalkState::Continue;
                        };
                        lock().failure = Some(root_failure(&message));
                        return WalkState::Quit;
                    }
                };
                if !entry.file_type().is_some_and(|kind| kind.is_file()) {
                    return WalkState::Continue;
                }
                let Ok(file) = open_for_reading(entry.path()) else {
                    return WalkState::Continue;
                };
                let relative = entry.path().strip_prefix(root).unwrap_or(entry.path());
                let reported = Path::new(".").join(relative);
                let mut collector = Collector::new(&matcher, &reported, limit, context);
                let reader = CancellableReader { file, context };
                if searcher
                    .search_reader(&matcher, reader, &mut collector)
                    .is_err()
                {
                    return WalkState::Continue;
                }
                let is_full = lock().output.add(collector, limit);
                if is_full {
                    return WalkState::Quit;
                }
                WalkState::Continue
            })
        });
    let DirectorySearch { output, failure } = shared
        .into_inner()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    if context.is_cancelled() {
        return Err(ABORTED.to_string());
    }
    if let Some(message) = failure {
        return Err(message);
    }
    Ok(output.finish(limit))
}

impl GrepOutput {
    /// True when there is one match more than the limit, which shows that the result is truncated.
    fn add(&mut self, collector: Collector, limit: u64) -> bool {
        if self.matches.len() as u64 > limit {
            return true;
        }
        self.truncated |= collector.omitted_record;
        self.matches.extend(collector.matches);
        self.matches.len() as u64 > limit
    }

    fn finish(mut self, limit: u64) -> Self {
        self.truncated |= self.matches.len() as u64 > limit;
        self.matches.truncate(limit as usize);
        // Files are searched in parallel, and each one adds its matches when it is done.
        self.matches
            .sort_by(|left, right| compare_utf16(&left.file, &right.file));
        self
    }
}

fn root_failure(message: &str) -> String {
    rg_failure(&format!(".: {message}"))
}

/// The error's own message when it is about `path` itself.
fn failure_at(error: &ignore::Error, path: &Path) -> Option<String> {
    match error {
        ignore::Error::WithDepth { err, .. } => failure_at(err, path),
        ignore::Error::WithPath { path: failed, err } if failed == path => Some(err.to_string()),
        _ => None,
    }
}

struct CancellableReader<'a> {
    file: File,
    context: &'a OperationContext,
}

impl Read for CancellableReader<'_> {
    fn read(&mut self, buffer: &mut [u8]) -> io::Result<usize> {
        if self.context.is_cancelled() {
            return Err(io::Error::other(ABORTED));
        }
        self.file.read(buffer)
    }
}

/// Collects the matching lines of one file, like ripgrep's JSON printer.
struct Collector<'a> {
    matcher: &'a RegexMatcher,
    context: &'a OperationContext,
    file: String,
    path_bytes: usize,
    limit: u64,
    matches: Vec<GrepMatch>,
    omitted_record: bool,
}

impl<'a> Collector<'a> {
    fn new(
        matcher: &'a RegexMatcher,
        path: impl AsRef<Path>,
        limit: u64,
        context: &'a OperationContext,
    ) -> Self {
        use std::os::unix::ffi::OsStrExt;
        let path = path.as_ref();
        Self {
            matcher,
            context,
            file: path_text(path),
            path_bytes: json_data_length(path.as_os_str().as_bytes()),
            limit,
            matches: Vec::new(),
            omitted_record: false,
        }
    }

    fn into_output(self, limit: u64) -> GrepOutput {
        let mut output = GrepOutput::default();
        output.add(self, limit);
        output.finish(limit)
    }

    /// `None` when `rg` would print more than `MAX_RECORD_BYTES` for the line.
    fn read_match(&self, found: &SinkMatch<'_>) -> io::Result<Option<GrepMatch>> {
        let line = found.bytes();
        if line.len() > MAX_RECORD_BYTES {
            return Ok(None);
        }
        let line_number = found.line_number().unwrap_or_default();
        let mut record_bytes = RECORD_FRAME_BYTES
            + self.path_bytes
            + json_data_length(line)
            + decimal_length(line_number)
            + decimal_length(found.absolute_byte_offset());
        let range = found.bytes_range_in_buffer();
        let content_end = range.start + line.strip_suffix(b"\n").unwrap_or(line).len();
        let mut spans: Vec<(usize, usize)> = Vec::new();
        self.matcher
            .find_iter_at(
                &found.buffer()[..content_end],
                range.start,
                |span: grep_matcher::Match| {
                    let (start, end) = (span.start() - range.start, span.end() - range.start);
                    // ripgrep leaves out an empty match at the end of a file without a last newline.
                    if start == line.len() {
                        return false;
                    }
                    record_bytes += submatch_record_length(&line[start..end], start, end);
                    spans.push((start, end));
                    record_bytes <= MAX_RECORD_BYTES + 1
                },
            )
            .map_err(|error| io::Error::other(error.to_string()))?;
        record_bytes -= usize::from(!spans.is_empty());
        if record_bytes > MAX_RECORD_BYTES {
            return Ok(None);
        }
        Ok(Some(GrepMatch {
            file: self.file.clone(),
            line: line_number,
            column: spans.first().map_or(0, |span| span.0) + 1,
            text: String::from_utf8_lossy(line).into_owned(),
            submatches: spans
                .into_iter()
                .map(|(start, end)| Submatch {
                    text: String::from_utf8_lossy(&line[start..end]).into_owned(),
                    start,
                    end,
                })
                .collect(),
        }))
    }
}

impl Sink for &mut Collector<'_> {
    type Error = io::Error;

    fn matched(&mut self, _: &Searcher, found: &SinkMatch<'_>) -> Result<bool, io::Error> {
        if self.context.is_cancelled() {
            return Err(io::Error::other(ABORTED));
        }
        match self.read_match(found)? {
            Some(entry) => self.matches.push(entry),
            None => self.omitted_record = true,
        }
        Ok(self.matches.len() as u64 <= self.limit)
    }
}

/// `{"type":"match","data":{"path":,"lines":,"line_number":,"absolute_offset":,"submatches":[]}}`
const RECORD_FRAME_BYTES: usize = 92;

/// One submatch and the comma after it.
fn submatch_record_length(text: &[u8], start: usize, end: usize) -> usize {
    r#"{"match":,"start":,"end":},"#.len()
        + json_data_length(text)
        + decimal_length(start as u64)
        + decimal_length(end as u64)
}

/// `{"text":"..."}`, or `{"bytes":"<base64>"}` for what is not UTF-8.
fn json_data_length(bytes: &[u8]) -> usize {
    if std::str::from_utf8(bytes).is_err() {
        return r#"{"bytes":""}"#.len() + bytes.len().div_ceil(3) * 4;
    }
    let escaped: usize = bytes
        .iter()
        .map(|byte| match byte {
            b'"' | b'\\' | b'\n' | b'\r' | b'\t' | 0x08 | 0x0c => 2,
            0x00..=0x1f => 6,
            _ => 1,
        })
        .sum();
    r#"{"text":""}"#.len() + escaped
}

fn decimal_length(number: u64) -> usize {
    number.checked_ilog10().unwrap_or(0) as usize + 1
}

#[cfg(test)]
mod tests {
    use serde_json::{Value, json};

    use super::super::search_paths::test_tree::{
        ALLOWED, DENIED, GIT_DIRECTORY, PROJECT, TestTree,
    };
    use super::*;
    use crate::context::test_context;

    fn grep_at(path: &str, pattern: &str, changes: Value) -> Value {
        let mut request = json!({
            "path": path,
            "denyPaths": [],
            "reportedPath": "shown.ts",
            "pattern": pattern,
            "maxResults": 100,
            "mode": "default",
        });
        let (Some(fields), Value::Object(changes)) = (request.as_object_mut(), changes) else {
            panic!("expected objects");
        };
        fields.extend(changes);
        let request: GrepRequest = serde_json::from_value(request).unwrap();
        let reply = grep(&request, &test_context()).unwrap();
        let mut reply: Value = serde_json::from_slice(&reply.json).unwrap();
        let mut result = reply["result"].take();
        if reply["fileHashes"] != json!({}) {
            result["fileHashes"] = reply["fileHashes"].take();
        }
        result
    }

    fn files_in(result: &Value) -> Vec<&str> {
        let results = result["results"].as_array().unwrap();
        results
            .iter()
            .map(|entry| entry["file"].as_str().unwrap())
            .collect()
    }

    fn search_text(text: &str, pattern: &str, changes: Value) -> Result<Value, FsError> {
        let mut request = json!({
            "reportedPath": "tool-result://resource",
            "pattern": pattern,
            "maxMatches": 10,
        });
        let (Some(fields), Value::Object(changes)) = (request.as_object_mut(), changes) else {
            panic!("expected objects");
        };
        fields.extend(changes);
        let request: GrepTextRequest = serde_json::from_value(request).unwrap();
        let context = test_context();
        context.input.push(text.as_bytes());
        let reply = grep_text(&request, &context)?;
        Ok(serde_json::from_slice(&reply.json).unwrap())
    }

    #[test]
    fn searches_only_the_selected_file() {
        let tree = TestTree::new(&[
            ("target.ts", "first\nneedle target\n"),
            ("sibling.ts", "needle sibling\n"),
        ]);
        let target = tree.path("target.ts");
        let detailed = json!({ "mode": "detailed", "fileExtensions": [".ts"] });
        assert_eq!(
            grep_at(&target, "needle", detailed),
            json!({
                "mode": "detailed",
                "truncated": false,
                "results": [{
                    "file": "shown.ts",
                    "line": 2,
                    "column": 1,
                    "text": "needle target\n",
                    "submatches": [{ "match": "needle", "start": 0, "end": 6 }],
                }],
            })
        );
        let other = grep_at(&target, "needle", json!({ "fileExtensions": ["js"] }));
        assert_eq!(other["results"], json!([]));
    }

    #[test]
    fn gives_anchors_for_the_real_path_of_a_symlink() {
        let tree = TestTree::new(&[("target.ts", "first\nneedle target\n")]);
        tree.link(&tree.root().join("target.ts"), "alias.ts");
        let result = grep_at(
            &tree.path("alias.ts"),
            "needle",
            json!({ "mode": "hashline" }),
        );
        assert_eq!(
            result["results"],
            json!([{
                "file": "shown.ts",
                "resolvedPath": tree.path("target.ts"),
                "fileHash": sha256_hex(b"first\nneedle target\n"),
                "line": 2,
                "text": format_line(2, "needle target"),
            }])
        );
    }

    #[test]
    fn a_line_too_long_for_an_anchor_gives_plain_results() {
        let long = format!("needle {}\nneedle\n", "a".repeat(3_000));
        let tree = TestTree::new(&[("a.txt", &long)]);
        let result = grep_at(&tree.path(""), "needle", json!({ "mode": "hashline" }));
        assert_eq!(result["mode"], json!("default"));
        assert_eq!(result["degradedFromHashline"], json!(true));
        assert_eq!(
            result["fileHashes"],
            json!({ tree.path("a.txt"): sha256_hex(long.as_bytes()) })
        );
        assert_eq!(result["warnings"][0]["actualLength"], json!(3_007));
        assert_eq!(files_in(&result), ["./a.txt", "./a.txt"]);
    }

    #[test]
    fn finds_text_that_looks_like_a_query() {
        let lines = [
            "<br />",
            "cd build/ && make",
            "*.ts files",
            "export {a,b} from",
            "!src/ x",
        ];
        for line in lines {
            let tree = TestTree::new(&[("a.md", &format!("before\n{line}\n"))]);
            let result = grep_at(&tree.path(""), line, json!({}));
            assert_eq!(
                result["results"],
                json!([{ "file": "./a.md", "line": 2, "text": format!("{line}\n") }])
            );
        }
    }

    #[test]
    fn cuts_a_long_line_and_reports_it() {
        let long = format!("needle {} needle\n", "\u{e9}".repeat(5_000));
        let tree = TestTree::new(&[("a.txt", &long), ("b.txt", "needle\n")]);
        let result = grep_at(&tree.path(""), "needle", json!({ "mode": "detailed" }));
        assert_eq!(result["truncated"], json!(true));
        assert_eq!(
            result["results"][0],
            json!({
                "file": "./a.txt",
                "line": 1,
                "column": 1,
                "text": format!("needle {}...[truncated]", "\u{e9}".repeat(505)),
                "submatches": [{ "match": "needle", "start": 0, "end": 6 }],
            })
        );
        assert_eq!(result["results"][1]["text"], json!("needle\n"));
    }

    #[test]
    fn leaves_out_ignored_denied_and_git_files() {
        let visible: &[&str] = &["./.github/ci.ts", "./src/.hidden.ts", "./src/a.ts"];
        for files in [PROJECT.to_vec(), [PROJECT, GIT_DIRECTORY].concat()] {
            let tree = TestTree::new(&files);
            for (extensions, expected) in [
                (json!([]), visible),
                (json!(["ts"]), visible),
                (json!(["env"]), &[]),
                (json!(["gen.ts"]), &[]),
            ] {
                let changes = json!({
                    "fileExtensions": extensions,
                    "denyPaths": [tree.path("private")],
                });
                let result = grep_at(&tree.path(""), "needle", changes);
                assert_eq!(files_in(&result), expected, "{extensions}");
            }
        }
    }

    #[test]
    fn leaves_out_denied_names_that_look_like_patterns() {
        for suffix in ["", "/in/file"] {
            let tree = TestTree::new(&[]);
            for name in DENIED.iter().chain(ALLOWED) {
                tree.write(&format!("{name}{suffix}"), "needle\n");
            }
            let denied: Vec<String> = DENIED.iter().map(|name| tree.path(name)).collect();
            let restricted = grep_at(&tree.path(""), "needle", json!({ "denyPaths": denied }));
            let mut expected: Vec<String> = ALLOWED
                .iter()
                .map(|name| format!("./{name}{suffix}"))
                .collect();
            expected.sort_unstable();
            assert_eq!(files_in(&restricted), expected);

            let changes = json!({ "denyPaths": denied, "dangerouslyAllow": true });
            let unrestricted = grep_at(&tree.path(""), "needle", changes);
            assert_eq!(files_in(&unrestricted).len(), DENIED.len() + ALLOWED.len());
        }
    }

    #[test]
    fn searches_beside_a_directory_that_it_may_not_read() {
        let tree = TestTree::new(&[
            ("ok/package.json", "{}\n"),
            ("blocked/package.json", "{}\n"),
        ]);
        tree.set_mode("blocked", 0);
        let is_root = std::fs::read_dir(tree.path("blocked")).is_ok();
        let result = grep_at(&tree.path(""), "{}", json!({}));
        tree.set_mode("blocked", 0o700);
        if is_root {
            return;
        }
        assert_eq!(files_in(&result), ["./ok/package.json"]);
        assert_eq!(result["error"], Value::Null);
    }

    #[test]
    fn reports_the_real_match_beside_text_that_is_not_utf8() {
        let tree = TestTree::new(&[]);
        tree.write("a.txt", b"\xff needle\n");
        let result = grep_at(&tree.path(""), "needle", json!({ "mode": "detailed" }));
        assert_eq!(result["results"][0]["text"], json!("\u{fffd} needle\n"));
        assert_eq!(result["results"][0]["column"], json!(3));
        let anchored = grep_at(&tree.path(""), "needle", json!({ "mode": "hashline" }));
        let error = anchored["error"].as_str().unwrap();
        assert!(
            error.ends_with("Use mode='default' to search it."),
            "{error}"
        );
    }

    #[test]
    fn refuses_what_is_neither_a_file_nor_a_directory() {
        let result = grep_at("/dev/null", "needle", json!({}));
        assert_eq!(
            result,
            json!({
                "mode": "default",
                "truncated": false,
                "results": [],
                "error": "Grep target '/dev/null' must be a regular file or directory",
            })
        );
    }

    #[test]
    fn explains_an_invalid_pattern_like_ripgrep() {
        let tree = TestTree::new(&[]);
        let error = |pattern: &str| {
            grep_at(&tree.path(""), pattern, json!({ "regex": true }))["error"]
                .as_str()
                .unwrap()
                .to_string()
        };
        assert_eq!(
            error("["),
            "rg exited with code 2: rg: regex parse error:\n    (?:[)\n       ^\nerror: \
             unclosed character class\n"
        );
        assert!(error("(?=a)").contains("Consider enabling PCRE2"));
    }

    #[test]
    fn stops_when_cancelled() {
        let tree = TestTree::new(&[("a.txt", "needle\n")]);
        for path in [tree.path(""), tree.path("a.txt")] {
            let request = json!({
                "path": path,
                "denyPaths": [],
                "reportedPath": "shown.ts",
                "pattern": "needle",
                "maxResults": 100,
                "mode": "default",
            });
            let request: GrepRequest = serde_json::from_value(request).unwrap();
            let context = test_context();
            context.cancel();
            let reply = grep(&request, &context).unwrap();
            let result: Value = serde_json::from_slice(&reply.json).unwrap();
            assert_eq!(result["result"]["error"], json!(ABORTED));
        }
    }

    #[test]
    fn searches_text_that_core_sends() {
        assert_eq!(
            search_text("first\nneedle here\nlast\n", "needle", json!({})).unwrap(),
            json!({
                "matches": [{
                    "file": "tool-result://resource",
                    "line": 2,
                    "column": 1,
                    "text": "needle here\n",
                    "submatches": [{ "match": "needle", "start": 0, "end": 6 }],
                }],
                "truncated": false,
            })
        );
    }

    #[test]
    fn stops_a_text_search_at_the_limit() {
        let text: String = (0..20_000)
            .map(|index| format!("needle {index}\n"))
            .collect();
        let result = search_text(&text, "needle", json!({ "maxMatches": 2 })).unwrap();
        assert_eq!(result["matches"].as_array().unwrap().len(), 2);
        assert_eq!(result["truncated"], json!(true));
    }

    #[test]
    fn a_text_search_reports_an_invalid_pattern() {
        assert!(search_text("content\n", "[", json!({ "regex": true })).is_err());
    }

    #[test]
    fn leaves_out_a_line_whose_matches_repeat_too_much() {
        let text = format!("{}\nab\n", "a".repeat(100_000));
        let result = search_text(&text, "a", json!({})).unwrap();
        assert_eq!(result["matches"][0]["line"], json!(2));
        assert_eq!(result["truncated"], json!(true));
    }
}
