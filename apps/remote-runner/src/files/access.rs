//! Which paths an operation may touch.

use std::path::{Path, PathBuf};

use serde::Deserialize;

use super::fsops::{canonicalize_as_far_as_exists, lexical_resolve, path_text, realpath};
use crate::errors::FsError;

/// Fields that every operation on a path has. Core resolves the paths, which must be absolute.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Target {
    pub path: String,
    pub deny_paths: Vec<String>,
    #[serde(default)]
    pub dangerously_allow: bool,
}

/// Each deny path as configured, and its real path when that differs.
pub struct DenyList {
    paths: Vec<String>,
}

impl DenyList {
    pub fn new(configured: &[String]) -> Self {
        let mut paths = Vec::new();
        for path in configured {
            let resolved = path_text(&lexical_resolve(Path::new(path)));
            let canonical = std::fs::canonicalize(&resolved)
                .map(|canonical| path_text(&canonical))
                .ok()
                .filter(|canonical| *canonical != resolved);
            paths.push(resolved);
            paths.extend(canonical);
        }
        Self { paths }
    }

    pub fn paths(&self) -> &[String] {
        &self.paths
    }

    pub fn denies(&self, path: &str) -> bool {
        let normalized = path_text(&lexical_resolve(Path::new(path)));
        self.paths.iter().any(|denied| {
            normalized == *denied
                || normalized
                    .strip_prefix(denied.as_str())
                    .is_some_and(|rest| rest.starts_with('/'))
        })
    }
}

impl Target {
    pub fn deny_list(&self) -> DenyList {
        DenyList::new(&self.deny_paths)
    }

    /// The real path. Both paths are checked, so a symlink cannot reach a denied one.
    pub fn resolve_existing(&self, operation: &str) -> Result<PathBuf, FsError> {
        self.resolve_with(operation, realpath)
    }

    /// The path can name a file that does not exist yet.
    pub fn resolve_for_writing(&self, operation: &str) -> Result<PathBuf, FsError> {
        self.resolve_with(operation, canonicalize_as_far_as_exists)
    }

    fn resolve_with(
        &self,
        operation: &str,
        canonicalize: impl FnOnce(&str) -> Result<String, FsError>,
    ) -> Result<PathBuf, FsError> {
        let denied = self.deny_list();
        let check = |path: &str| {
            if self.dangerously_allow || !denied.denies(path) {
                return Ok(());
            }
            Err(FsError::other(
                "EACCES",
                format!("Access denied: '{path}' is blocked for {operation}"),
            ))
        };
        check(&self.path)?;
        let canonical = canonicalize(&self.path)?;
        check(&canonical)?;
        Ok(PathBuf::from(canonical))
    }
}
