//! Node's `path.posix` for the patch tool, which reports paths as Node formats them.

use std::path::Path;

use super::fsops::{lexical_resolve, path_text};

pub fn is_absolute(path: &str) -> bool {
    path.starts_with('/')
}

/// `path.resolve` for an absolute base.
pub fn resolve(base: &str, path: &str) -> String {
    path_text(&lexical_resolve(&Path::new(base).join(path)))
}

pub fn dirname(path: &str) -> String {
    let trimmed = path.trim_end_matches('/');
    if trimmed.is_empty() {
        return if path.is_empty() { "." } else { "/" }.to_string();
    }
    let Some(slash) = trimmed.rfind('/') else {
        return ".".to_string();
    };
    if slash == 0 {
        return "/".to_string();
    }
    trimmed[..slash].to_string()
}

pub fn basename(path: &str) -> &str {
    let trimmed = path.trim_end_matches('/');
    trimmed
        .rfind('/')
        .map_or(trimmed, |slash| &trimmed[slash + 1..])
}

/// `path.relative` for absolute paths.
pub fn relative(from: &str, to: &str) -> String {
    let from = resolve("/", from);
    let to = resolve("/", to);
    let segments = |path: &str| -> Vec<String> {
        path.split('/')
            .filter(|segment| !segment.is_empty())
            .map(str::to_string)
            .collect()
    };
    let (from, to) = (segments(&from), segments(&to));
    let common = from.iter().zip(&to).take_while(|(a, b)| a == b).count();
    let mut result = vec!["..".to_string(); from.len() - common];
    result.extend_from_slice(&to[common..]);
    result.join("/")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn matches_node() {
        assert_eq!(resolve("/a/b", "../c/./d"), "/a/c/d");
        assert_eq!(resolve("/a", "/x//y/.."), "/x");
        assert_eq!(dirname("/a/b/"), "/a");
        assert_eq!(dirname("/a"), "/");
        assert_eq!(basename("/a/b//"), "b");
        assert_eq!(basename("/"), "");
        assert_eq!(relative("/a/b", "/a/c/d"), "../c/d");
        assert_eq!(relative("/a/b", "/a/b/c"), "c");
        assert_eq!(relative("/a", "/a"), "");
        assert_eq!(relative("/", "/a"), "a");
    }
}
