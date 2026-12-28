//! Path helpers that `grep` and `glob` share.

use std::cmp::Ordering;
use std::path::Path;

use nix::unistd::{AccessFlags, access};

use super::paths::relative;

/// Without this permission, `rg` and `fd` cannot start in the directory.
pub fn can_enter(directory: &Path) -> bool {
    directory.is_dir() && access(directory, AccessFlags::X_OK).is_ok()
}

/// The order that JavaScript sorts strings in.
pub fn compare_utf16(left: &str, right: &str) -> Ordering {
    left.encode_utf16().cmp(right.encode_utf16())
}

pub fn utf16_length(text: &str) -> usize {
    text.chars().map(char::len_utf16).sum()
}

/// Ignore patterns, anchored at `base`, for the denied paths below it.
pub fn deny_patterns(base: &str, denied: &[String]) -> Vec<String> {
    denied
        .iter()
        .map(|path| relative(base, path))
        .filter(|path| !path.is_empty() && path != ".." && !path.starts_with("../"))
        .map(|path| format!("/{}", escape_glob(&path)))
        .collect()
}

/// A pattern that matches only this text. White space is in braces because the reader of ignore
/// patterns cuts it off at the end.
fn escape_glob(text: &str) -> String {
    let mut escaped = String::with_capacity(text.len());
    for character in text.chars() {
        if matches!(character, '\\' | '*' | '?' | '[' | ']' | '{' | '}') {
            escaped.push('\\');
        }
        if character.is_whitespace() || character == '\u{feff}' {
            escaped.extend(['{', character, '}']);
            continue;
        }
        escaped.push(character);
    }
    escaped
}

#[cfg(test)]
pub mod test_tree {
    use std::fs;
    use std::os::unix::fs::PermissionsExt;
    use std::path::{Path, PathBuf};
    use std::sync::atomic::{AtomicUsize, Ordering};

    static CREATED: AtomicUsize = AtomicUsize::new(0);

    /// A temporary directory, whose name has characters that patterns use.
    pub struct TestTree {
        parent: PathBuf,
    }

    impl TestTree {
        pub fn new(files: &[(&str, &str)]) -> Self {
            let number = CREATED.fetch_add(1, Ordering::Relaxed);
            let name = format!("lilac-search-{}-{number}", std::process::id());
            let parent = fs::canonicalize(std::env::temp_dir())
                .expect("a temporary directory exists")
                .join(name);
            let tree = Self { parent };
            fs::create_dir_all(tree.root()).expect("the tree is new");
            for (name, text) in files {
                tree.write(name, text);
            }
            tree
        }

        pub fn root(&self) -> PathBuf {
            self.parent.join("[names] {a} ")
        }

        pub fn path(&self, name: &str) -> String {
            self.root().join(name).to_string_lossy().into_owned()
        }

        pub fn write(&self, name: &str, content: impl AsRef<[u8]>) {
            let path = self.root().join(name);
            fs::create_dir_all(path.parent().expect("the file is in the tree"))
                .expect("the directory can be created");
            fs::write(path, content).expect("the file can be written");
        }

        pub fn link(&self, target: &Path, name: &str) {
            std::os::unix::fs::symlink(target, self.root().join(name)).expect("the link is new");
        }

        pub fn set_mode(&self, name: &str, mode: u32) {
            fs::set_permissions(self.root().join(name), fs::Permissions::from_mode(mode))
                .expect("the mode can be changed");
        }
    }

    impl Drop for TestTree {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.parent);
        }
    }

    /// Files that a search has to leave out, beside others.
    pub const PROJECT: &[(&str, &str)] = &[
        (".gitignore", ".env\nbuild/\n*.gen.ts\n"),
        (".env", "TOKEN=needle\n"),
        (".github/ci.ts", "needle\n"),
        ("build/out.ts", "needle\n"),
        ("private/key.ts", "needle\n"),
        ("src/a.gen.ts", "needle\n"),
        ("src/a.ts", "needle\n"),
        ("src/.hidden.ts", "needle\n"),
    ];

    pub const GIT_DIRECTORY: &[(&str, &str)] = &[
        (".git/HEAD", "ref: refs/heads/main\n"),
        (".git/needle.ts", "needle\n"),
    ];

    /// Names that look like patterns.
    pub const DENIED: &[&str] = &[
        "plain",
        "[x]",
        "a[b]c",
        "[!a]",
        "{a,b}",
        "a*b",
        "**",
        "q?r",
        "!not",
        "#hash",
        "back\\slash",
        "end\\",
        "[",
        "{",
        "..dots",
        "two words",
        "end ",
        "end\t",
        "end\u{a0}",
        "-v",
    ];

    /// Names that the ones above would match as patterns.
    pub const ALLOWED: &[&str] = &[
        "x",
        "abc",
        "b",
        "a",
        "aXb",
        "qXr",
        "not",
        "hash",
        "backslash",
        "dots",
        "end",
        "v",
        "nested/plain",
        "nested/[x]",
    ];
}
