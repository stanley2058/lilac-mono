//! Finds paths by glob. Core first ran `fd` and checked each path with Bun's glob matching, and this
//! keeps both, because they do not agree on every pattern.

use std::collections::HashSet;
use std::ffi::OsString;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use globset::{GlobBuilder, GlobSet, GlobSetBuilder};
use ignore::overrides::OverrideBuilder;
use ignore::{WalkBuilder, WalkState};
use serde::{Deserialize, Serialize};

use super::Reply;
use super::access::{DenyList, Target};
use super::fsops::{path_text, stat};
use super::glob_match::GlobMatcher;
use super::paths::relative;
use super::search_paths::{can_enter, compare_utf16, deny_patterns, utf16_length};
use crate::context::OperationContext;
use crate::errors::FsError;

/// `fd` sorts its results when there are few of them and they come soon. Before either limit, a
/// result that is cut off has to be the start of the sorted one.
const MAX_SORTED_RESULTS: usize = 1000;
const MAX_SORTED_TIME: Duration = Duration::from_millis(100);
/// A regular expression cannot nest much deeper, so `fd` refused such a pattern. Reading one could
/// also use up the stack.
const MAX_BRACE_DEPTH: usize = 250;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum GlobMode {
    Default,
    Detailed,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GlobRequest {
    #[serde(flatten)]
    pub target: Target,
    /// What `~` stands for in a pattern.
    pub home: String,
    pub patterns: Vec<String>,
    pub max_entries: u64,
    pub mode: GlobMode,
}

#[derive(Debug, Serialize)]
struct GlobEntry {
    path: String,
    #[serde(rename = "type")]
    kind: &'static str,
    size: u64,
}

#[derive(Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
struct GlobResult {
    mode: Option<GlobMode>,
    truncated: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    paths: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    entries: Option<Vec<GlobEntry>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<String>,
}

impl GlobResult {
    fn empty(mode: GlobMode) -> Self {
        let is_default = mode == GlobMode::Default;
        Self {
            mode: Some(mode),
            paths: is_default.then(Vec::new),
            entries: (!is_default).then(Vec::new),
            ..Self::default()
        }
    }
}

struct Found {
    paths: Vec<String>,
    truncated: bool,
}

pub fn glob(request: &GlobRequest, context: &OperationContext) -> Result<Reply, FsError> {
    let result = find(request, context).unwrap_or_else(|error| GlobResult {
        error: Some(error.message),
        ..GlobResult::empty(request.mode)
    });
    Reply::json(&result)
}

fn find(request: &GlobRequest, context: &OperationContext) -> Result<GlobResult, FsError> {
    let root = request.target.resolve_existing("glob")?;
    let written = |pattern: &str| relative_pattern(pattern, &request.target.path, &request.home);
    let mut includes = Vec::new();
    let mut excludes = Vec::new();
    for pattern in &request.patterns {
        match pattern.strip_prefix('!') {
            Some(excluded) => excludes.push(written(excluded)),
            None if pattern.is_empty() => {}
            None => includes.push(written(pattern)),
        }
    }
    excludes.retain(|pattern| !pattern.is_empty());
    excludes.push("**/.git/**".to_string());
    if includes.is_empty() {
        return Ok(GlobResult::empty(request.mode));
    }

    let scope = Scope {
        root: &root,
        limit: usize::try_from(request.max_entries).unwrap_or(usize::MAX - 1),
        denied: (!request.target.dangerously_allow).then(|| request.target.deny_list()),
        context,
    };
    let found = search(&scope, &includes, &excludes);
    context.check_cancelled()?;
    let Some(found) = found else {
        return walk(&scope, &includes, &excludes, request.mode);
    };
    let mut result = GlobResult {
        truncated: found.truncated,
        ..GlobResult::empty(request.mode)
    };
    if request.mode == GlobMode::Default {
        result.paths = Some(found.paths);
        return Ok(result);
    }
    let mut entries = Vec::new();
    for path in found.paths {
        entries.extend(describe(&root, path)?);
    }
    result.entries = Some(entries);
    Ok(result)
}

/// `None` when the path is gone or may not be read.
fn describe(root: &Path, path: String) -> Result<Option<GlobEntry>, FsError> {
    match stat(root.join(&path)) {
        Ok(stats) => Ok(Some(GlobEntry {
            path,
            kind: stats.kind,
            size: stats.size,
        })),
        Err(error) if is_skippable(&error) => Ok(None),
        Err(error) => Err(error),
    }
}

fn is_skippable(error: &FsError) -> bool {
    matches!(
        error.code.as_str(),
        "EACCES" | "EPERM" | "ENOENT" | "ENOTDIR"
    )
}

fn relative_pattern(pattern: &str, base: &str, home: &str) -> String {
    let expanded = match pattern.strip_prefix('~') {
        Some("") => home.to_string(),
        Some(rest) if rest.starts_with('/') => format!("{home}{rest}"),
        _ => pattern.to_string(),
    };
    let mut pattern = expanded.as_str();
    while let Some(rest) = without_current_directory(pattern) {
        pattern = rest;
    }
    if !pattern.starts_with('/') {
        return pattern.to_string();
    }
    let relative = relative(base, pattern);
    if relative.is_empty() {
        return ".".to_string();
    }
    relative
}

/// The text after `./`, or `None` when it does not start with that.
fn without_current_directory(pattern: &str) -> Option<&str> {
    Some(pattern.strip_prefix("./")?.trim_start_matches('/'))
}

struct Scope<'a> {
    root: &'a Path,
    limit: usize,
    denied: Option<DenyList>,
    context: &'a OperationContext,
}

impl Scope<'_> {
    fn denies(&self, relative: &str) -> bool {
        self.denied
            .as_ref()
            .is_some_and(|denied| denied.denies(&path_text(&self.root.join(relative))))
    }
}

struct Excludes {
    patterns: Vec<GlobMatcher>,
}

impl Excludes {
    fn new(patterns: &[String]) -> Self {
        Self {
            patterns: patterns.iter().map(|it| GlobMatcher::new(it)).collect(),
        }
    }

    fn has(&self, path: &str) -> bool {
        self.patterns
            .iter()
            .any(|pattern| pattern.matches_entry(path))
    }

    fn has_path_or_parent(&self, path: &str) -> bool {
        std::iter::successors(Some(path), |path| Some(path.rsplit_once('/')?.0))
            .take_while(|path| !path.is_empty())
            .any(|path| self.has(path))
    }
}

/// Finds what `fd` would, or returns `None` when it could not answer.
fn search(scope: &Scope, includes: &[String], excludes: &[String]) -> Option<Found> {
    // `./!a` has become a pattern that excludes.
    let excluded: Vec<&str> = includes
        .iter()
        .filter_map(|pattern| pattern.strip_prefix('!'))
        .chain(excludes.iter().map(String::as_str))
        .map(|pattern| without_current_directory(pattern).unwrap_or(pattern))
        .filter(|pattern| !pattern.is_empty())
        .collect();
    let includes: Vec<&str> = includes
        .iter()
        .map(String::as_str)
        .filter(|pattern| !pattern.is_empty() && !pattern.starts_with('!'))
        .collect();
    let search = Search {
        scope,
        excludes: Excludes::new(&excluded.iter().map(ToString::to_string).collect::<Vec<_>>()),
        pruned: pruned_patterns(scope, &excluded),
        uses_ignore_rules: includes
            .iter()
            .all(|pattern| is_for_files(pattern) && !names_node_modules(pattern)),
    };
    let mut paths: Vec<String> = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();
    let mut searched: HashSet<&str> = HashSet::new();
    for pattern in includes {
        if paths.len() > scope.limit || !searched.insert(pattern) {
            continue;
        }
        let matcher = GlobMatcher::new(pattern);
        if let Some(root) = search.matching_literal_root(pattern, &matcher, &seen)? {
            seen.insert(root.clone());
            paths.push(root);
            if paths.len() > scope.limit {
                break;
            }
        }
        for path in search.find(pattern, &matcher, &seen)? {
            if paths.len() > scope.limit {
                break;
            }
            seen.insert(path.clone());
            paths.push(path);
        }
    }
    let truncated = paths.len() > scope.limit;
    paths.truncate(scope.limit);
    paths.sort_by(|left, right| compare_utf16(left, right));
    Some(Found { paths, truncated })
}

/// Patterns for directories that the walk leaves out. The other patterns are checked for each path.
fn pruned_patterns(scope: &Scope, excluded: &[&str]) -> Vec<String> {
    let names = excluded.iter().filter_map(|pattern| {
        let name = pattern.strip_prefix("**/")?.trim_end_matches('/');
        let name = name.strip_suffix("/**")?;
        let is_name = !name.is_empty() && !name.contains(|it| is_glob_character(it) || it == '/');
        let has_one_slash = !pattern.ends_with("//");
        (is_name && has_one_slash).then(|| name.to_string())
    });
    let denied = scope
        .denied
        .iter()
        .flat_map(|denied| deny_patterns(&path_text(scope.root), denied.paths()));
    names.chain(denied).collect()
}

fn is_glob_character(character: char) -> bool {
    matches!(
        character,
        '*' | '?' | '[' | ']' | '{' | '}' | '(' | ')' | '!' | '+' | '@'
    )
}

/// A pattern for file names leaves out what ignore rules exclude, such as `.env` files and build
/// output. A pattern for directories, or for packages in `node_modules`, lists everything.
fn is_for_files(pattern: &str) -> bool {
    pattern
        .rsplit(['\\', '/'])
        .next()
        .is_some_and(|name| name.contains('.'))
}

fn names_node_modules(pattern: &str) -> bool {
    pattern
        .split(['\\', '/'])
        .any(|name| name == "node_modules")
}

/// The directory that a pattern spells out before its first wildcard.
fn literal_root(pattern: &str) -> String {
    let mut root: Vec<&str> = Vec::new();
    for segment in pattern.split('/').filter(|segment| !segment.is_empty()) {
        if segment == "." || segment == ".." {
            return String::new();
        }
        if segment.contains(is_glob_character) {
            return root.join("/");
        }
        root.push(segment);
    }
    root.pop();
    root.join("/")
}

/// No path outside it can match. Empty when that is not certain.
fn directory_to_search(pattern: &str) -> String {
    let root = literal_root(pattern);
    if root.contains('\\') {
        return String::new();
    }
    root
}

struct Search<'a> {
    scope: &'a Scope<'a>,
    excludes: Excludes,
    pruned: Vec<String>,
    uses_ignore_rules: bool,
}

struct Match {
    /// The first of the pattern's `fd` globs that finds it.
    rank: usize,
    path: PathBuf,
}

impl Search<'_> {
    /// `fd` does not list the directory that it starts from. The outer `None` hands the search over
    /// to the plain walk, which reads a symlink's target.
    fn matching_literal_root(
        &self,
        pattern: &str,
        matcher: &GlobMatcher,
        seen: &HashSet<String>,
    ) -> Option<Option<String>> {
        let root = literal_root(pattern);
        if root.is_empty()
            || seen.contains(&root)
            || self.scope.denies(&root)
            || !matcher.matches_entry(&root)
            || self.excludes.has_path_or_parent(&root)
        {
            return Some(None);
        }
        let path = self.scope.root.join(&root);
        match fs::symlink_metadata(&path) {
            Ok(metadata) if metadata.is_symlink() => None,
            Ok(_) => Some(Some(root)),
            Err(error) if is_skippable(&FsError::from_io(&error, "lstat", &path)) => Some(None),
            Err(_) => None,
        }
    }

    /// The matching paths in the order in which `fd` would list them.
    fn find(
        &self,
        pattern: &str,
        matcher: &GlobMatcher,
        seen: &HashSet<String>,
    ) -> Option<Vec<String>> {
        let scope = self.scope;
        let globs = fd_globs(pattern)?;
        let mut overrides = OverrideBuilder::new(scope.root);
        for pruned in &self.pruned {
            overrides.add(&format!("!{pruned}")).ok()?;
        }
        let overrides = overrides.build().ok()?;
        if !can_enter(scope.root) {
            return None;
        }

        let started = Instant::now();
        let found: Mutex<Vec<Match>> = Mutex::default();
        let wanted = scope.limit.saturating_sub(seen.len()).saturating_add(1);
        let mut builder = WalkBuilder::new(scope.root);
        builder
            .standard_filters(self.uses_ignore_rules)
            .hidden(false)
            .require_git(false)
            .current_dir(scope.root)
            .overrides(overrides)
            .threads(0);
        if self.uses_ignore_rules {
            builder.add_custom_ignore_filename(".fdignore");
        }
        let start = scope.root.join(directory_to_search(pattern));
        builder.filter_entry(move |entry| {
            start.starts_with(entry.path()) || entry.path().starts_with(&start)
        });
        builder.build_parallel().run(|| {
            Box::new(|entry| {
                if scope.context.is_cancelled() {
                    return WalkState::Quit;
                }
                let Ok(entry) = entry else {
                    return WalkState::Continue;
                };
                let Ok(relative) = entry.path().strip_prefix(scope.root) else {
                    return WalkState::Continue;
                };
                if entry.depth() == 0 {
                    return WalkState::Continue;
                }
                let Some(rank) = globs.matches(relative).into_iter().min() else {
                    return WalkState::Continue;
                };
                let text = path_text(relative);
                if seen.contains(&text)
                    || !matcher.matches_entry(&text)
                    || self.excludes.has_path_or_parent(&text)
                    || scope.denies(&text)
                {
                    return WalkState::Continue;
                }
                let path = relative.to_path_buf();
                let mut found = found
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner());
                found.push(Match { rank, path });
                let is_unsorted =
                    found.len() > MAX_SORTED_RESULTS || started.elapsed() > MAX_SORTED_TIME;
                if is_unsorted && found.len() >= wanted {
                    return WalkState::Quit;
                }
                WalkState::Continue
            })
        });
        let mut found = found
            .into_inner()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        found.sort_by(|left, right| (left.rank, &left.path).cmp(&(right.rank, &right.path)));
        Some(found.iter().map(|it| path_text(&it.path)).collect())
    }
}

fn deepest_brace(pattern: &str) -> usize {
    let depth = pattern.chars().scan(0_usize, |depth, character| {
        match character {
            '{' => *depth += 1,
            '}' => *depth = depth.saturating_sub(1),
            _ => {}
        }
        Some(*depth)
    });
    depth.max().unwrap_or_default()
}

/// The globs that `fd` was started with, one after the other. `None` when it would refuse one.
fn fd_globs(pattern: &str) -> Option<GlobSet> {
    if deepest_brace(pattern) > MAX_BRACE_DEPTH {
        return None;
    }
    let candidates = if has_extended_glob(pattern) {
        // `fd` does not read those, so it lists everything below the root.
        vec![
            Path::new(&literal_root(pattern))
                .join("**")
                .to_string_lossy()
                .into_owned(),
        ]
    } else {
        let without_slash = pattern.trim_end_matches('/');
        let without_globstar = without_slash.strip_suffix("/**").unwrap_or(without_slash);
        vec![
            without_globstar.to_string(),
            without_slash.to_string(),
            pattern.to_string(),
        ]
    };
    let mut globs = GlobSetBuilder::new();
    for candidate in candidates.iter().filter(|it| !it.is_empty()) {
        let mut glob = GlobBuilder::new(candidate);
        globs.add(glob.literal_separator(true).build().ok()?);
    }
    globs.build().ok()
}

fn has_extended_glob(pattern: &str) -> bool {
    ["+(", "@(", "?(", "!(", "*("]
        .iter()
        .any(|opening| pattern.contains(opening))
}

/// Lists directories one after the other, without ignore rules and in the order of the filesystem.
fn walk(
    scope: &Scope,
    includes: &[String],
    excludes: &[String],
    mode: GlobMode,
) -> Result<GlobResult, FsError> {
    let mut walk = Walk {
        scope,
        includes: Excludes::new(includes),
        excludes: Excludes::new(excludes),
        mode,
        seen: HashSet::new(),
        result: GlobResult::empty(mode),
    };
    for root in search_roots(includes) {
        walk.enter(&root)?;
    }
    Ok(walk.result)
}

/// The directories to start from, without those inside another one.
fn search_roots(patterns: &[String]) -> Vec<String> {
    let mut roots: Vec<String> = patterns.iter().map(|it| literal_root(it)).collect();
    roots.sort_by_key(|root| utf16_length(root));
    if roots.first().is_some_and(String::is_empty) {
        return vec![String::new()];
    }
    let mut kept: Vec<String> = Vec::new();
    for root in roots {
        let is_inside = |parent: &String| Path::new(&root).starts_with(parent);
        if !kept.iter().any(is_inside) {
            kept.push(root);
        }
    }
    kept
}

struct Walk<'a> {
    scope: &'a Scope<'a>,
    includes: Excludes,
    excludes: Excludes,
    mode: GlobMode,
    seen: HashSet<String>,
    result: GlobResult,
}

impl Walk<'_> {
    fn enter(&mut self, directory: &str) -> Result<(), FsError> {
        self.scope.context.check_cancelled()?;
        if self.result.truncated || self.scope.denies(directory) {
            return Ok(());
        }
        if !directory.is_empty() {
            if self.excludes.has(directory) {
                return Ok(());
            }
            self.add_if_included(directory)?;
        }
        let path = self.scope.root.join(directory);
        let failed = |error: std::io::Error, syscall| {
            let error = FsError::from_io(&error, syscall, &path);
            if is_skippable(&error) {
                Ok(())
            } else {
                Err(error)
            }
        };
        let entries = match fs::read_dir(&path) {
            Ok(entries) => entries,
            Err(error) => return failed(error, "opendir"),
        };
        for entry in entries {
            if self.result.truncated {
                return Ok(());
            }
            let entry = match entry {
                Ok(entry) => entry,
                Err(error) => return failed(error, "scandir"),
            };
            let name: OsString = entry.file_name();
            let name = name.to_string_lossy();
            let relative = if directory.is_empty() {
                name.into_owned()
            } else {
                format!("{directory}/{name}")
            };
            if self.scope.denies(&relative) || self.excludes.has(&relative) {
                continue;
            }
            self.add_if_included(&relative)?;
            if entry.file_type().is_ok_and(|kind| kind.is_dir()) {
                self.enter(&relative)?;
            }
        }
        Ok(())
    }

    fn add_if_included(&mut self, path: &str) -> Result<(), FsError> {
        if !self.includes.has(path) || !self.seen.insert(path.to_string()) {
            return Ok(());
        }
        let count = self.result.paths.as_ref().map_or(0, Vec::len)
            + self.result.entries.as_ref().map_or(0, Vec::len);
        if count >= self.scope.limit {
            self.result.truncated = true;
            return Ok(());
        }
        if self.mode == GlobMode::Default {
            self.result
                .paths
                .get_or_insert_default()
                .push(path.to_string());
            return Ok(());
        }
        let entry = describe(self.scope.root, path.to_string())?;
        self.result.entries.get_or_insert_default().extend(entry);
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use serde_json::{Value, json};

    use super::super::search_paths::test_tree::{
        ALLOWED, DENIED, GIT_DIRECTORY, PROJECT, TestTree,
    };
    use super::*;
    use crate::context::test_context;

    const WORKSPACE: &[(&str, &str)] = &[
        ("root.txt", "root\n"),
        ("src/a.ts", "export const alpha = 1;\n"),
        ("src/b.ts", "export const beta = 1;\n"),
    ];

    fn glob_with(tree: &TestTree, patterns: &[&str], changes: Value) -> Value {
        let mut request = json!({
            "path": tree.root(),
            "denyPaths": [],
            "home": tree.root(),
            "patterns": patterns,
            "maxEntries": 100,
            "mode": "default",
        });
        let (Some(fields), Value::Object(changes)) = (request.as_object_mut(), changes) else {
            panic!("expected objects");
        };
        fields.extend(changes);
        let request: GlobRequest = serde_json::from_value(request).unwrap();
        let reply = glob(&request, &test_context()).unwrap();
        serde_json::from_slice(&reply.json).unwrap()
    }

    fn found(tree: &TestTree, patterns: &[&str]) -> Value {
        glob_with(tree, patterns, json!({}))["paths"].take()
    }

    #[test]
    fn matches_absolute_patterns() {
        let tree = TestTree::new(WORKSPACE);
        let at = |name: &str| tree.path(name);
        assert_eq!(found(&tree, &[&at("*")]), json!(["root.txt", "src"]));
        assert_eq!(found(&tree, &[&at("src/a.ts")]), json!(["src/a.ts"]));
        assert_eq!(
            found(&tree, &[&at("src/*.ts"), &format!("!{}", at("src/b.ts"))]),
            json!(["src/a.ts"])
        );
        assert_eq!(found(&tree, &["~/src/a.ts"]), json!(["src/a.ts"]));
        assert_eq!(found(&tree, &[&at("../outside.ts")]), json!([]));
    }

    #[test]
    fn does_not_enter_an_excluded_directory() {
        let tree = TestTree::new(WORKSPACE);
        assert_eq!(found(&tree, &["src/**/*.ts", "!src"]), json!([]));
        assert_eq!(found(&tree, &["src/a.ts", "!src"]), json!([]));
    }

    #[test]
    fn matches_directories_and_symlinks() {
        let tree = TestTree::new(WORKSPACE);
        tree.write("src/generated.ts/x", "");
        tree.link(&tree.root().join("src/a.ts"), "src/alias.ts");
        tree.link(&tree.root().join("missing.ts"), "broken.ts");
        assert_eq!(
            glob_with(&tree, &["**/*.ts"], json!({})),
            json!({
                "mode": "default",
                "truncated": false,
                "paths": ["broken.ts", "src/a.ts", "src/alias.ts", "src/b.ts", "src/generated.ts"],
            })
        );
        let detailed = glob_with(&tree, &["*.ts", "src/a*.ts"], json!({ "mode": "detailed" }));
        assert_eq!(
            detailed["entries"],
            json!([
                { "path": "src/a.ts", "type": "file", "size": 24 },
                { "path": "src/alias.ts", "type": "file", "size": 24 },
            ])
        );
    }

    #[test]
    fn matches_nothing_after_a_last_globstar_or_slash() {
        let tree = TestTree::new(WORKSPACE);
        tree.write("src/a/x", "");
        tree.write("src/b/y", "");
        let all = json!([
            "root.txt", "src", "src/a", "src/a.ts", "src/a/x", "src/b", "src/b.ts", "src/b/y",
        ]);
        assert_eq!(found(&tree, &["**/"]), all);
        assert_eq!(found(&tree, &["**/a/**"]), json!(["src/a", "src/a/x"]));
        assert_eq!(found(&tree, &["src/"]), json!(["src"]));
        assert_eq!(found(&tree, &["*/"]), json!(["root.txt", "src"]));
    }

    #[test]
    fn leaves_out_ignored_denied_and_git_files() {
        let visible = json!([".github/ci.ts", "src/.hidden.ts", "src/a.ts"]);
        let sources = json!(["src", "src/.hidden.ts", "src/a.gen.ts", "src/a.ts"]);
        let cases: [(&[&str], Value); 11] = [
            (&["**/*.ts"], visible.clone()),
            (&["**/*.@(ts|js)"], visible),
            (&["src/!(b).ts"], json!(["src/.hidden.ts", "src/a.ts"])),
            (&["**/*.ts", "!**/@(ci|a).ts"], json!(["src/.hidden.ts"])),
            (&["**/.env"], json!([])),
            (&["**/.@(env|gitignore)"], json!([".gitignore"])),
            (&["build/*.ts"], json!([])),
            (&["private/**"], json!([])),
            (&["@(private|src)/**"], sources),
            (&[".git/**"], json!([])),
            (&["build/**"], json!(["build", "build/out.ts"])),
        ];
        for files in [PROJECT.to_vec(), [PROJECT, GIT_DIRECTORY].concat()] {
            let tree = TestTree::new(&files);
            for (patterns, expected) in &cases {
                let denied = json!({ "denyPaths": [tree.path("private")] });
                let result = glob_with(&tree, patterns, denied);
                assert_eq!(result["paths"], *expected, "{patterns:?}");
            }
        }
    }

    #[test]
    fn leaves_out_denied_names_that_look_like_patterns() {
        let tree = TestTree::new(&[]);
        for name in DENIED.iter().chain(ALLOWED) {
            tree.write(&format!("{name}/file"), "");
        }
        let denied: Vec<String> = DENIED.iter().map(|name| tree.path(name)).collect();
        // A pattern that `fd` refuses leaves the search to the plain walk.
        for patterns in [&["*"][..], &["*", "[/{"]] {
            let mut result = glob_with(&tree, patterns, json!({ "denyPaths": denied }));
            let mut expected: Vec<&str> = ALLOWED
                .iter()
                .copied()
                .filter(|name| !name.contains('/'))
                .chain(["nested"])
                .collect();
            expected.sort_unstable();
            let paths = result["paths"].as_array_mut().unwrap();
            paths.sort_by(|left, right| left.as_str().cmp(&right.as_str()));
            assert_eq!(*paths, expected, "{patterns:?}");
        }
    }

    #[test]
    fn skips_a_directory_that_it_may_not_read() {
        let tree = TestTree::new(&[
            ("ok/package.json", "{}\n"),
            ("blocked/package.json", "{}\n"),
        ]);
        tree.set_mode("blocked", 0);
        let is_root = std::fs::read_dir(tree.path("blocked")).is_ok();
        let result = glob_with(&tree, &["**/package.json"], json!({}));
        tree.set_mode("blocked", 0o700);
        if is_root {
            return;
        }
        assert_eq!(result["paths"], json!(["ok/package.json"]));
        assert_eq!(result["error"], Value::Null);
    }

    #[test]
    fn cuts_the_sorted_list_at_the_limit() {
        let tree = TestTree::new(WORKSPACE);
        let result = glob_with(&tree, &["**/*"], json!({ "maxEntries": 2 }));
        assert_eq!(result["paths"], json!(["root.txt", "src"]));
        assert_eq!(result["truncated"], json!(true));
    }

    #[test]
    fn stops_when_cancelled() {
        let tree = TestTree::new(WORKSPACE);
        let context = test_context();
        context.cancel();
        for patterns in [json!(["**/*"]), json!(["**/*", "[/{"])] {
            let request = json!({
                "path": tree.root(),
                "denyPaths": [],
                "home": "/",
                "patterns": patterns,
                "maxEntries": 100,
                "mode": "default",
            });
            let request: GlobRequest = serde_json::from_value(request).unwrap();
            let reply = glob(&request, &context).unwrap();
            let result: Value = serde_json::from_slice(&reply.json).unwrap();
            assert_eq!(result["error"], json!("The operation was aborted"));
        }
    }
}
