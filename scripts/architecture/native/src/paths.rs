//! Path questions answered the way `node:path` answered them when identities were registered.

use std::path::{Component, Path};

use regex::RegexSet;

pub struct ProductionFiles {
    exclusions: RegexSet,
}

impl ProductionFiles {
    pub fn new(exclusions: &[String]) -> Result<Self, String> {
        let patterns = exclusions.iter().map(|pattern| format!("(?i){pattern}"));
        let exclusions = RegexSet::new(patterns).map_err(|error| error.to_string())?;
        Ok(Self { exclusions })
    }

    pub fn contains(&self, file_name: &str, workspace_root: &str) -> bool {
        let relative = module_path(workspace_root, file_name);
        if relative == ".." || relative.starts_with("../") {
            return false;
        }
        let mut parts = workspace_root.rsplit('/');
        let (name, scope) = (parts.next().unwrap_or(""), parts.next().unwrap_or(""));
        if scope != "apps" && scope != "packages" {
            return !self.exclusions.is_match(&relative);
        }
        !self
            .exclusions
            .is_match(&format!("{scope}/{name}/{relative}"))
    }
}

/// `path.resolve`.
pub fn resolve(base: &str, path: &str) -> String {
    let joined = Path::new(base).join(path);
    let mut parts: Vec<&str> = Vec::new();
    for component in joined.components() {
        match component {
            Component::Normal(part) => parts.push(part.to_str().unwrap_or("")),
            Component::ParentDir => {
                parts.pop();
            }
            _ => {}
        }
    }
    format!("/{}", parts.join("/"))
}

/// `path.relative` between two absolute paths.
pub fn module_path(from: &str, to: &str) -> String {
    if let Some(rest) = to.strip_prefix(from)
        && let Some(inside) = rest.strip_prefix('/')
    {
        return inside.to_owned();
    }
    let from: Vec<&str> = from.split('/').filter(|part| !part.is_empty()).collect();
    let to: Vec<&str> = to.split('/').filter(|part| !part.is_empty()).collect();
    let shared = from
        .iter()
        .zip(&to)
        .take_while(|(left, right)| left == right)
        .count();
    let up = std::iter::repeat_n("..", from.len() - shared);
    up.chain(to[shared..].iter().copied())
        .collect::<Vec<_>>()
        .join("/")
}

/// Matches a rule zone: `**` spans directories and `*` stays within one.
pub fn matches_pattern(file: &str, pattern: &str) -> bool {
    if pattern == "**" {
        return true;
    }
    if let Some(prefix) = pattern.strip_suffix("/**") {
        let prefix = prefix.strip_suffix('/').unwrap_or(prefix);
        return file == prefix
            || file
                .strip_prefix(prefix)
                .is_some_and(|rest| rest.starts_with('/'));
    }
    matches_glob(file, pattern)
}

fn matches_glob(file: &str, pattern: &str) -> bool {
    let Some(star) = pattern.find('*') else {
        return file == pattern;
    };
    let Some(rest) = file.strip_prefix(&pattern[..star]) else {
        return false;
    };
    let spans_directories = pattern[star..].starts_with("**");
    let remaining = &pattern[star + if spans_directories { 2 } else { 1 }..];
    for (index, character) in rest.char_indices() {
        if matches_glob(&rest[index..], remaining) {
            return true;
        }
        if character == '/' && !spans_directories {
            return false;
        }
    }
    matches_glob("", remaining)
}

pub fn is_default_library_path(file_name: &str) -> bool {
    let name = file_name.rsplit('/').next().unwrap_or("");
    name.strip_prefix("lib.")
        .and_then(|rest| rest.strip_suffix(".d.ts"))
        .is_some_and(|library| !library.is_empty())
}
