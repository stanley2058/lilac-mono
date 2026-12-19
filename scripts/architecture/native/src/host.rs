//! A compiler host that parses a file once for every program that loads it.

use std::fmt::Display;
use std::hash::{BuildHasher, BuildHasherDefault};
use std::sync::{Arc, Mutex, OnceLock};

use tsrs_ast::SourceFileParseOptions;
use tsrs_compiler::CompilerHost;
use tsrs_contentmapper::{self as contentmapper, Mapper, Project};
use tsrs_core::P;
use tsrs_core::tspath::Path;
use tsrs_diagnostics::Message;
use tsrs_tsoptions::ParsedCommandLine;
use tsrs_vfs::{FS, bundled};

use crate::disk::WorkspaceDisk;
use crate::ts::{Map, SourceFile};

type Parsed = Arc<OnceLock<Option<SourceFile>>>;

const SHARDS: usize = 64;

/// Files by how they are parsed. Binding writes only to the file, so programs can share it.
pub struct ParsedFiles(Vec<Mutex<Map<SourceFileParseOptions, Parsed>>>);

impl ParsedFiles {
    pub fn new() -> Self {
        Self((0..SHARDS).map(|_| Mutex::default()).collect())
    }

    fn entry(&self, options: &SourceFileParseOptions) -> Parsed {
        let hash =
            BuildHasherDefault::<rustc_hash::FxHasher>::default().hash_one(&options.file_name);
        let shard = &self.0[(hash >> 32) as usize % SHARDS];
        let mut files = shard.lock().expect("no parse panicked");
        files.entry(options.clone()).or_default().clone()
    }
}

pub struct SharedHost {
    inner: Arc<dyn CompilerHost>,
    disk: Arc<WorkspaceDisk>,
    files: &'static ParsedFiles,
}

impl SharedHost {
    pub fn new(
        inner: Arc<dyn CompilerHost>,
        disk: Arc<WorkspaceDisk>,
        files: &'static ParsedFiles,
    ) -> Arc<Self> {
        Arc::new(Self { inner, disk, files })
    }
}

impl CompilerHost for SharedHost {
    fn fs(&self) -> &dyn FS {
        self.inner.fs()
    }

    fn default_library_path(&self) -> &str {
        self.inner.default_library_path()
    }

    fn get_current_directory(&self) -> &str {
        self.inner.get_current_directory()
    }

    fn trace(&self, message: &'static Message, arguments: &[&dyn Display]) {
        self.inner.trace(message, arguments);
    }

    fn get_source_file(&self, options: SourceFileParseOptions) -> Option<SourceFile> {
        if !bundled::is_bundled(&options.file_name) {
            self.disk.record_read(&options.file_name);
        }
        let entry = self.files.entry(&options);
        *entry.get_or_init(|| self.inner.get_source_file(options))
    }

    fn get_content_mapped_source_files(
        &self,
        options: SourceFileParseOptions,
        mapper: &Mapper,
    ) -> Result<contentmapper::SourceFiles, contentmapper::Error> {
        self.inner.get_content_mapped_source_files(options, mapper)
    }

    fn content_mapper_project(&self) -> Option<Arc<dyn Project>> {
        self.inner.content_mapper_project()
    }

    fn get_resolved_project_reference(
        &self,
        file_name: &str,
        path: Path,
    ) -> Option<P<ParsedCommandLine>> {
        self.inner.get_resolved_project_reference(file_name, path)
    }
}
