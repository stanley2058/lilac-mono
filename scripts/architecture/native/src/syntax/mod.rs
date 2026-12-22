//! Rules that one file decides by itself, without types.

mod blob_storage;
mod branches;
mod exception_flow;
mod presentation;
mod record_guards;
mod result_callbacks;
mod stores;
mod test_waits;
mod tree;

use std::path::Path;
use std::sync::atomic::{AtomicUsize, Ordering};

use regex::RegexSet;
use serde::Serialize;

use crate::model::{SyntaxPolicy, Workspace};
use tree::{Tree, without_extension};

#[derive(Serialize)]
pub struct SyntaxFinding {
    pub rule: &'static str,
    pub kind: &'static str,
    pub symbol: String,
    pub message: String,
    pub file: String,
    pub line: usize,
    pub column: usize,
}

/// A file by the names that the manifest uses.
pub struct SourceModule {
    pub workspace: Option<String>,
    /// Within the workspace, without an extension.
    pub module: String,
}

impl SourceModule {
    /// The module that a relative import names.
    fn resolve(&self, specifier: &str) -> String {
        let mut parts: Vec<&str> = self.module.split('/').collect();
        parts.pop();
        for part in specifier.split('/') {
            match part {
                "" | "." => {}
                ".." if parts.last().is_some_and(|last| *last != "..") => {
                    parts.pop();
                }
                part => parts.push(part),
            }
        }
        parts.join("/")
    }
}

/// The workspace that an import reaches, and the module where the import names one.
fn imported_module<'a>(
    source: &SourceModule,
    specifier: &str,
    workspaces: &'a [Workspace],
) -> Option<(&'a Workspace, Option<String>)> {
    if specifier.starts_with('.') {
        let own = workspaces
            .iter()
            .find(|workspace| source.workspace.as_ref() == Some(&workspace.name))?;
        let module = source.resolve(specifier);
        return Some((own, Some(without_extension(&module).to_owned())));
    }
    workspaces.iter().find_map(|workspace| {
        let rest = specifier.strip_prefix(workspace.package_name.as_str())?;
        if rest.is_empty() {
            return Some((workspace, None));
        }
        let module = rest.strip_prefix('/')?;
        Some((workspace, Some(without_extension(module).to_owned())))
    })
}

enum Scope {
    Workspace(usize),
    Scripts,
    Tests,
}

struct Scanned {
    path: String,
    scope: Scope,
}

fn patterns(patterns: &[String]) -> Result<RegexSet, String> {
    let patterns = patterns.iter().map(|pattern| format!("(?i){pattern}"));
    RegexSet::new(patterns).map_err(|error| error.to_string())
}

fn is_script(path: &str) -> bool {
    without_extension(path).len() < path.len()
}

/// Paths of the script files below a directory, relative to the root and in order.
fn script_files(root: &Path, directory: &str, excluded: &RegexSet) -> Result<Vec<String>, String> {
    let mut files = Vec::new();
    let mut directories = vec![directory.to_owned()];
    while let Some(directory) = directories.pop() {
        let entries = std::fs::read_dir(root.join(&directory))
            .map_err(|error| format!("{directory} is not readable: {error}"))?;
        for entry in entries {
            let entry = entry.map_err(|error| error.to_string())?;
            let path = format!("{directory}/{}", entry.file_name().to_string_lossy());
            if excluded.is_match(&path) {
                continue;
            }
            let kind = entry.file_type().map_err(|error| error.to_string())?;
            if kind.is_dir() {
                directories.push(path);
            } else if kind.is_file() && is_script(&path) {
                files.push(path);
            }
        }
    }
    files.sort();
    Ok(files)
}

fn select_files(root: &Path, policy: &SyntaxPolicy) -> Result<Vec<Scanned>, String> {
    let not_production = patterns(&policy.production_file_exclusions)?;
    let is_test = patterns(&policy.test_files.patterns)?;
    let not_test = patterns(&policy.test_files.exclusions)?;
    let mut selected = Vec::new();
    for (index, workspace) in policy.workspaces.iter().enumerate() {
        let files = script_files(root, &workspace.root, &not_production)?;
        selected.extend(files.into_iter().map(|path| Scanned {
            path,
            scope: Scope::Workspace(index),
        }));
    }
    let exists = |directory: &str| root.join(directory).is_dir();
    if exists("scripts") {
        let files = script_files(root, "scripts", &not_production)?;
        selected.extend(files.into_iter().map(|path| Scanned {
            path,
            scope: Scope::Scripts,
        }));
    }
    for directory in policy.test_files.roots.iter().filter(|root| exists(root)) {
        let files = script_files(root, directory, &not_test)?;
        let tests = files.into_iter().filter(|path| is_test.is_match(path));
        selected.extend(tests.map(|path| Scanned {
            path,
            scope: Scope::Tests,
        }));
    }
    Ok(selected)
}

/// Finds what breaks a syntax rule, by file.
pub fn scan(root: &Path, policy: &SyntaxPolicy) -> Result<Vec<SyntaxFinding>, String> {
    let files = select_files(root, policy)?;
    let next = AtomicUsize::new(0);
    let threads = std::thread::available_parallelism()
        .map_or(1, std::num::NonZero::get)
        .min(files.len());
    let work = || {
        let mut found = Vec::new();
        loop {
            let index = next.fetch_add(1, Ordering::Relaxed);
            let Some(file) = files.get(index) else {
                return Ok(found);
            };
            let findings = scan_file(root, file, policy)?;
            if !findings.is_empty() {
                found.push((index, findings));
            }
        }
    };
    let results: Vec<Result<_, String>> = std::thread::scope(|scope| {
        let running: Vec<_> = (0..threads)
            .map(|_| {
                std::thread::Builder::new()
                    .stack_size(crate::STACK_BYTES)
                    .spawn_scoped(scope, work)
                    .expect("the system can start a thread")
            })
            .collect();
        running
            .into_iter()
            .map(|thread| {
                thread
                    .join()
                    .unwrap_or_else(|_| Err("The syntax scan panicked.".to_owned()))
            })
            .collect()
    });
    let mut found = Vec::new();
    for result in results {
        found.extend(result?);
    }
    found.sort_by_key(|(index, _)| *index);
    Ok(found
        .into_iter()
        .flat_map(|(_, findings)| findings)
        .collect())
}

fn scan_file(
    root: &Path,
    file: &Scanned,
    policy: &SyntaxPolicy,
) -> Result<Vec<SyntaxFinding>, String> {
    let bytes = std::fs::read(root.join(&file.path))
        .map_err(|error| format!("{} is not readable: {error}", file.path))?;
    let text = String::from_utf8_lossy(&bytes).into_owned();
    let mentions_wait = ["sleep", "setTimeout", "\\"]
        .iter()
        .any(|name| text.contains(name));
    if matches!(file.scope, Scope::Tests) && !mentions_wait {
        return Ok(Vec::new());
    }
    let region = tsrs_core::arena::Region::new_scratch(1 << 18);
    let _scope = region.enter();
    let tree = Tree::parse(&file.path, text);
    Ok(match file.scope {
        Scope::Workspace(index) => check_production(&tree, &file.path, index, policy),
        Scope::Scripts => {
            let source = SourceModule {
                workspace: None,
                module: file.path.clone(),
            };
            blob_storage::check(&tree, &source, &policy.workspaces, &policy.blob_storage)
        }
        Scope::Tests => test_waits::check(&tree),
    })
}

fn check_production(
    tree: &Tree,
    path: &str,
    workspace: usize,
    policy: &SyntaxPolicy,
) -> Vec<SyntaxFinding> {
    let workspaces = &policy.workspaces;
    let workspace = &workspaces[workspace];
    let source = SourceModule {
        workspace: Some(workspace.name.clone()),
        module: without_extension(&path[workspace.root.len() + 1..]).to_owned(),
    };
    let adapters: Vec<_> = workspace
        .exception_adapters
        .iter()
        .filter(|adapter| without_extension(&adapter.identity.module) == source.module)
        .collect();
    [
        blob_storage::check(tree, &source, workspaces, &policy.blob_storage),
        branches::check_else_after_terminal(tree),
        exception_flow::check(tree, &adapters),
        result_callbacks::check(tree),
        presentation::check(tree, &source, workspace, workspaces),
        branches::check_redundancy(tree),
        stores::check_decoding(tree, &source, workspace),
        stores::check_transactions(tree, &source, workspace),
        branches::check_disjunctive_chains(tree),
        record_guards::check(tree, &source, &policy.canonical_record_guards),
    ]
    .into_iter()
    .flatten()
    .collect()
}
