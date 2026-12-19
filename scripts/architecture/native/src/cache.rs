//! Findings of the last run, reused for a workspace while nothing that decided them has changed.

use std::os::unix::fs::MetadataExt;
use std::path::Path;

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::disk::{Disk, Inputs, WorkspaceDisk};
use crate::model::Finding;
use crate::ts::Map;

#[derive(Default, Deserialize, Serialize)]
pub struct Cache {
    /// The analyzer that found them.
    analyzer: String,
    paths: Vec<String>,
    entries: Vec<Entry>,
}

#[derive(Deserialize, Serialize)]
struct Entry {
    /// What the runner asked.
    request: String,
    /// Positions in `paths`.
    inputs: Inputs<usize>,
    state: String,
    findings: Vec<Finding>,
}

/// A workspace that this run judged.
pub struct Fresh<'a> {
    pub request: &'a str,
    pub disk: &'a WorkspaceDisk,
    pub findings: &'a [Finding],
}

impl Cache {
    /// Empty if there is none that this analyzer can use.
    pub fn read(file: &Path) -> Self {
        let cache: Self = std::fs::read(file)
            .ok()
            .and_then(|text| serde_json::from_slice(&text).ok())
            .unwrap_or_default();
        if analyzer_version().is_none_or(|version| version != cache.analyzer) {
            return Self::default();
        }
        cache
    }

    pub fn findings(&self, request: &str, disk: &Disk) -> Option<&[Finding]> {
        let entry = self.entry(request)?;
        let inputs = self.inputs(entry)?;
        (digest([disk.describe(&inputs)]) == entry.state).then_some(&entry.findings)
    }

    fn entry(&self, request: &str) -> Option<&Entry> {
        self.entries.iter().find(|entry| entry.request == request)
    }

    fn inputs(&self, entry: &Entry) -> Option<Inputs<&str>> {
        let known = |list: &[usize]| list.iter().all(|&path| path < self.paths.len());
        let Inputs {
            probed,
            read,
            resolved,
        } = &entry.inputs;
        if !known(probed) || !known(read) || !known(resolved) {
            return None;
        }
        Some(entry.inputs.map(|&path| self.paths[path].as_str()))
    }

    /// Replaces the file with the reused entries and those of the workspaces judged now.
    pub fn write(
        &self,
        file: &Path,
        reused: &[&str],
        fresh: &[Fresh],
        disk: &Disk,
    ) -> std::io::Result<()> {
        let Some(analyzer) = analyzer_version() else {
            return Ok(());
        };
        let mut paths = PathTable::default();
        let mut entries: Vec<Entry> = Vec::new();
        for request in reused {
            let Some(entry) = self.entry(request) else {
                continue;
            };
            let Some(inputs) = self.inputs(entry) else {
                continue;
            };
            entries.push(Entry {
                request: entry.request.clone(),
                inputs: inputs.map(|path| paths.position(path)),
                state: entry.state.clone(),
                findings: entry.findings.clone(),
            });
        }
        for Fresh {
            request,
            disk: seen,
            findings,
        } in fresh
        {
            let inputs = seen.inputs();
            let inputs = inputs.map(String::as_str);
            if !disk.is_settled(&inputs) {
                continue;
            }
            entries.push(Entry {
                request: (*request).to_owned(),
                state: digest([disk.describe(&inputs)]),
                inputs: inputs.map(|path| paths.position(path)),
                findings: findings.to_vec(),
            });
        }
        let cache = Self {
            analyzer,
            paths: paths.paths,
            entries,
        };
        let partial = file.with_extension(format!("{}.tmp", std::process::id()));
        std::fs::write(&partial, serde_json::to_vec(&cache)?)?;
        std::fs::rename(&partial, file)
    }
}

#[derive(Default)]
struct PathTable {
    paths: Vec<String>,
    positions: Map<String, usize>,
}

impl PathTable {
    fn position(&mut self, path: &str) -> usize {
        if let Some(&position) = self.positions.get(path) {
            return position;
        }
        let position = self.paths.len();
        self.paths.push(path.to_owned());
        self.positions.insert(path.to_owned(), position);
        position
    }
}

pub fn digest<Part: AsRef<[u8]>>(parts: impl IntoIterator<Item = Part>) -> String {
    let mut hash = Sha256::new();
    for part in parts {
        let part = part.as_ref();
        hash.update((part.len() as u64).to_le_bytes());
        hash.update(part);
    }
    let bytes = hash.finalize();
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

fn analyzer_version() -> Option<String> {
    let metadata = std::env::current_exe().and_then(std::fs::metadata).ok()?;
    Some(format!(
        "{}:{}:{}.{}",
        metadata.ino(),
        metadata.size(),
        metadata.mtime(),
        metadata.mtime_nsec()
    ))
}
