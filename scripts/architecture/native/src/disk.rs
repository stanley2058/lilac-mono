//! The file system as one run sees it, and what each workspace asked of it.

use std::fmt::Write;
use std::os::unix::fs::MetadataExt;
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use tsrs_core::collections::SyncMap;
use tsrs_vfs::{Entries, FS, FileInfo, cachedvfs, osvfs};

/// A clock tick of the coarsest file timestamps. A later change can repeat a younger timestamp.
const TIMESTAMP_TICK: Duration = Duration::from_millis(10);

/// Identifies the content of a path. Taken before the content is read, so a change in between
/// leaves a stamp that the next run does not find again.
#[derive(Clone, Copy)]
enum Stamp {
    Missing,
    Directory(Version),
    File(Version),
}

#[derive(Clone, Copy)]
struct Version {
    device: u64,
    inode: u64,
    size: u64,
    modified: (i64, i64),
    changed: (i64, i64),
}

impl Stamp {
    fn take(path: &str) -> Self {
        let Ok(metadata) = std::fs::metadata(path) else {
            return Self::Missing;
        };
        let version = Version {
            device: metadata.dev(),
            inode: metadata.ino(),
            size: metadata.size(),
            modified: (metadata.mtime(), metadata.mtime_nsec()),
            changed: (metadata.ctime(), metadata.ctime_nsec()),
        };
        if metadata.is_dir() {
            return Self::Directory(version);
        }
        Self::File(version)
    }

    fn kind(self) -> char {
        match self {
            Self::Missing => '-',
            Self::Directory(_) => 'd',
            Self::File(_) => 'f',
        }
    }

    fn version(self) -> Option<Version> {
        match self {
            Self::Missing => None,
            Self::Directory(version) | Self::File(version) => Some(version),
        }
    }
}

/// Answers each question once, for every workspace.
pub struct Disk {
    started: Duration,
    stamps: SyncMap<String, Stamp>,
    inner: cachedvfs::FS<&'static dyn FS>,
}

impl Disk {
    pub fn new() -> Self {
        let now = SystemTime::now().duration_since(UNIX_EPOCH);
        Self {
            started: now.unwrap_or_default(),
            stamps: SyncMap::default(),
            inner: cachedvfs::from(osvfs::fs()),
        }
    }

    fn stamp(&self, path: &str) -> Stamp {
        if let Some(stamp) = self.stamps.load(path) {
            return stamp;
        }
        let stamp = Stamp::take(path);
        self.stamps.load_or_store(path.to_owned(), stamp).0
    }

    /// Describes everything that a workspace saw. Equal descriptions mean equal answers.
    pub fn describe(&self, inputs: &Inputs<&str>) -> String {
        let mut state = String::new();
        for path in &inputs.probed {
            state.push(self.stamp(path).kind());
        }
        for path in &inputs.read {
            let stamp = self.stamp(path);
            state.push(stamp.kind());
            if let Some(version) = stamp.version() {
                let Version {
                    device,
                    inode,
                    size,
                    modified,
                    changed,
                } = version;
                let _ = write!(state, "{device} {inode} {size} {modified:?} {changed:?}");
            }
        }
        for path in &inputs.resolved {
            state.push_str(&self.inner.realpath(path));
            state.push('\0');
        }
        state
    }

    /// Whether every file was read well after its last change, so that its stamp is its own.
    pub fn is_settled(&self, inputs: &Inputs<&str>) -> bool {
        let limit = self.started.saturating_sub(TIMESTAMP_TICK);
        let limit = (limit.as_secs() as i64, i64::from(limit.subsec_nanos()));
        let stamps = inputs.read.iter().map(|path| self.stamp(path));
        stamps
            .filter_map(Stamp::version)
            .all(|version| version.changed < limit)
    }
}

/// The paths that decided an analysis, by what was asked of them.
#[derive(Deserialize, Serialize)]
pub struct Inputs<Path> {
    /// Whether it is a file, a directory or missing.
    pub probed: Vec<Path>,
    /// The text of a file or the entries of a directory.
    pub read: Vec<Path>,
    /// Where its symbolic links lead.
    pub resolved: Vec<Path>,
}

impl<Path> Inputs<Path> {
    pub fn map<'a, Other>(&'a self, mut to: impl FnMut(&'a Path) -> Other) -> Inputs<Other> {
        Inputs {
            probed: self.probed.iter().map(&mut to).collect(),
            read: self.read.iter().map(&mut to).collect(),
            resolved: self.resolved.iter().map(&mut to).collect(),
        }
    }
}

/// The disk for one workspace, with a record of what it asked.
pub struct WorkspaceDisk {
    disk: &'static Disk,
    probed: SyncMap<String, ()>,
    read: SyncMap<String, ()>,
    resolved: SyncMap<String, ()>,
}

impl WorkspaceDisk {
    pub fn new(disk: &'static Disk) -> Arc<Self> {
        Arc::new(Self {
            disk,
            probed: SyncMap::default(),
            read: SyncMap::default(),
            resolved: SyncMap::default(),
        })
    }

    pub fn inputs(&self) -> Inputs<String> {
        let mut probed = self.probed.keys();
        probed.retain(|path| self.read.load(path.as_str()).is_none());
        Inputs {
            probed,
            read: self.read.keys(),
            resolved: self.resolved.keys(),
        }
    }

    fn probe(&self, path: &str) -> Stamp {
        record(&self.probed, path);
        self.disk.stamp(path)
    }

    /// Also for a file that another workspace has read and parsed.
    pub fn record_read(&self, path: &str) {
        record(&self.read, path);
        self.disk.stamp(path);
    }
}

/// The symbolic links in a directory. `Entries` leaves out those that lead nowhere, and their
/// targets can appear without a change to the directory.
fn links(directory: &str) -> Vec<String> {
    let entries = std::fs::read_dir(directory).into_iter().flatten().flatten();
    entries
        .filter(|entry| entry.file_type().is_ok_and(|kind| kind.is_symlink()))
        .filter_map(|entry| entry.file_name().into_string().ok())
        .collect()
}

fn record(paths: &SyncMap<String, ()>, path: &str) {
    if paths.load(path).is_none() {
        paths.store(path.to_owned(), ());
    }
}

const READ_ONLY: &str = "The analyzer does not write files.";

impl FS for WorkspaceDisk {
    fn use_case_sensitive_file_names(&self) -> bool {
        self.disk.inner.use_case_sensitive_file_names()
    }

    fn file_exists(&self, path: &str) -> bool {
        matches!(self.probe(path), Stamp::File(_))
    }

    fn directory_exists(&self, path: &str) -> bool {
        matches!(self.probe(path), Stamp::Directory(_))
    }

    fn read_file(&self, path: &str) -> Option<String> {
        self.record_read(path);
        self.disk.inner.read_file(path)
    }

    fn get_accessible_entries(&self, path: &str) -> Entries {
        self.record_read(path);
        // Before the listing, so that a target which appears in between leaves a state that the next
        // run does not find again.
        for link in links(path) {
            self.probe(&format!("{path}/{link}"));
        }
        self.disk.inner.get_accessible_entries(path)
    }

    fn stat(&self, path: &str) -> Option<FileInfo> {
        self.record_read(path);
        self.disk.inner.stat(path)
    }

    fn realpath(&self, path: &str) -> String {
        record(&self.resolved, path);
        self.disk.inner.realpath(path)
    }

    fn write_file(&self, _: &str, _: &str) -> Result<(), String> {
        Err(READ_ONLY.to_owned())
    }

    fn append_file(&self, _: &str, _: &str) -> Result<(), String> {
        Err(READ_ONLY.to_owned())
    }

    fn remove(&self, _: &str) -> Result<(), String> {
        Err(READ_ONLY.to_owned())
    }

    fn chtimes(&self, _: &str, _: SystemTime, _: SystemTime) -> Result<(), String> {
        Err(READ_ONLY.to_owned())
    }
}
