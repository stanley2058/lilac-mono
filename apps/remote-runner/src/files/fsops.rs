use std::fs;
use std::io::{Read, Write};
use std::os::unix::fs::{FileTypeExt, OpenOptionsExt};
use std::path::{Component, Path, PathBuf};

use sha2::{Digest, Sha256};

use crate::errors::FsError;

#[derive(Debug)]
pub struct Stats {
    pub kind: &'static str,
    pub size: u64,
}

pub fn file_kind(file_type: fs::FileType) -> &'static str {
    if file_type.is_symlink() {
        "symlink"
    } else if file_type.is_file() {
        "file"
    } else if file_type.is_dir() {
        "directory"
    } else if file_type.is_socket() {
        "socket"
    } else if file_type.is_block_device() {
        "block_device"
    } else if file_type.is_char_device() {
        "character_device"
    } else if file_type.is_fifo() {
        "fifo"
    } else {
        "unknown"
    }
}

pub fn sha256_hex(bytes: &[u8]) -> String {
    hex(&Sha256::digest(bytes))
}

pub fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

pub fn path_text(path: &Path) -> String {
    path.to_string_lossy().into_owned()
}

pub fn realpath(path: &str) -> Result<String, FsError> {
    let path = Path::new(path);
    fs::canonicalize(path)
        .map(|canonical| path_text(&canonical))
        .map_err(|error| FsError::from_io(&error, "realpath", path))
}

/// Normalizes `.` and `..` without touching the filesystem, like Node's `path.resolve`.
pub fn lexical_resolve(path: &Path) -> PathBuf {
    let mut resolved = PathBuf::from("/");
    for component in path.components() {
        match component {
            Component::RootDir | Component::Prefix(_) | Component::CurDir => {}
            Component::ParentDir => {
                resolved.pop();
            }
            Component::Normal(part) => resolved.push(part),
        }
    }
    resolved
}

const MAX_FOLLOWED_SYMLINKS: u32 = 40;

/// Resolves symlinks for the part of the path that exists and appends the rest. `realpath` does not
/// see a cycle that passes through a missing directory, so this counts the links.
pub fn canonicalize_as_far_as_exists(input: &str) -> Result<String, FsError> {
    let mut current = lexical_resolve(Path::new(input));
    let mut missing: Vec<std::ffi::OsString> = Vec::new();
    let mut followed_symlinks = 0;
    let finish = |base: &Path, missing: &[std::ffi::OsString]| {
        let mut joined = base.to_path_buf();
        for segment in missing {
            joined.push(segment);
        }
        path_text(&lexical_resolve(&joined))
    };
    loop {
        match fs::canonicalize(&current) {
            Ok(canonical) => return Ok(finish(&canonical, &missing)),
            Err(error) if !is_missing(&error) => {
                return Err(FsError::from_io(&error, "realpath", &current));
            }
            Err(_) => {}
        }
        match fs::symlink_metadata(&current) {
            Ok(metadata) if metadata.file_type().is_symlink() => {
                followed_symlinks += 1;
                if followed_symlinks > MAX_FOLLOWED_SYMLINKS {
                    return Err(FsError::from_io(
                        &std::io::Error::from_raw_os_error(nix::errno::Errno::ELOOP as i32),
                        "realpath",
                        Path::new(input),
                    ));
                }
                let target = fs::read_link(&current)
                    .map_err(|error| FsError::from_io(&error, "readlink", &current))?;
                current = if target.is_absolute() {
                    lexical_resolve(&target)
                } else {
                    let parent = current.parent().map(Path::to_path_buf).unwrap_or_default();
                    lexical_resolve(&parent.join(target))
                };
                continue;
            }
            Ok(_) => {}
            Err(error) if !is_missing(&error) => {
                return Err(FsError::from_io(&error, "lstat", &current));
            }
            Err(_) => {}
        }
        let Some(parent) = current.parent().map(Path::to_path_buf) else {
            return Ok(finish(&current, &missing));
        };
        if parent == current {
            return Ok(finish(&current, &missing));
        }
        if let Some(name) = current.file_name() {
            missing.insert(0, name.to_os_string());
        }
        current = parent;
    }
}

fn is_missing(error: &std::io::Error) -> bool {
    matches!(
        error.raw_os_error().map(nix::errno::Errno::from_raw),
        Some(nix::errno::Errno::ENOENT | nix::errno::Errno::ENOTDIR)
    ) || error.kind() == std::io::ErrorKind::NotFound
}

pub fn stat(path: impl AsRef<Path>) -> Result<Stats, FsError> {
    let path = path.as_ref();
    let metadata = fs::metadata(path).map_err(|error| FsError::from_io(&error, "stat", path))?;
    Ok(Stats {
        kind: file_kind(metadata.file_type()),
        size: metadata.len(),
    })
}

/// Refuses pipes, sockets, and devices, which can wait for their other end or never end. A directory
/// passes, so that the operation reports its own error for it.
fn open_regular(path: &Path, options: &mut fs::OpenOptions) -> Result<fs::File, FsError> {
    if let Ok(metadata) = fs::metadata(path)
        && !metadata.is_file()
        && !metadata.is_dir()
    {
        return Err(FsError::other(
            "EFTYPE",
            format!("EFTYPE: not a regular file, open '{}'", path.display()),
        ));
    }
    // A pipe that took the file's place after the check must not block the open.
    options
        .custom_flags(nix::libc::O_NONBLOCK)
        .open(path)
        .map_err(|error| FsError::from_io(&error, "open", path))
}

pub fn open_for_reading(path: &Path) -> Result<fs::File, FsError> {
    open_regular(path, fs::OpenOptions::new().read(true))
}

/// Returns the first bytes and the size of the file.
pub fn read_prefix(path: &Path, limit: u64) -> Result<(Vec<u8>, u64), FsError> {
    let file = open_for_reading(path)?;
    let total_bytes = file
        .metadata()
        .map_err(|error| FsError::from_io(&error, "fstat", path))?
        .len();
    let mut bytes = Vec::new();
    file.take(limit.min(total_bytes))
        .read_to_end(&mut bytes)
        .map_err(|error| FsError::from_read(&error))?;
    Ok((bytes, total_bytes))
}

/// Opens then reads, reporting each step's failure the way Node does.
pub fn read_all(path: &Path) -> Result<Vec<u8>, FsError> {
    let mut file = open_for_reading(path)?;
    let mut bytes = Vec::new();
    file.read_to_end(&mut bytes)
        .map_err(|error| FsError::from_read(&error))?;
    Ok(bytes)
}

/// Refuses bytes that are not UTF-8, because writing the text back would change them.
pub fn read_text(path: impl AsRef<Path>) -> Result<String, FsError> {
    let path = path.as_ref();
    String::from_utf8(read_all(path)?).map_err(|_| {
        FsError::other(
            "EILSEQ",
            format!(
                "EILSEQ: not valid UTF-8 text, read '{}'. Use bash to edit this file.",
                path.display()
            ),
        )
    })
}

pub fn write_text(path: &Path, content: &str, create_parents: bool) -> Result<(), FsError> {
    if create_parents && let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|error| FsError::from_io(&error, "mkdir", parent))?;
    }
    let mut file = open_regular(
        path,
        fs::OpenOptions::new()
            .write(true)
            .create(true)
            .truncate(true),
    )?;
    file.write_all(content.as_bytes())
        .map_err(|error| FsError::from_write(&error))
}

pub fn unlink(path: &Path) -> Result<(), FsError> {
    fs::remove_file(path).map_err(|error| FsError::from_io(&error, "unlink", path))
}
