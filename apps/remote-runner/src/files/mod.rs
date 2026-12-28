//! File operations. Core's tools were first written in TypeScript, and these keep their results.
//!
//! An operation answers with the tool's result, which also describes expected failures. It returns
//! `Err` only when there is no such result.

pub mod access;
pub mod edit;
pub mod fsops;
pub mod glob;
pub mod glob_match;
pub mod grep;
pub mod hashline;
pub mod patch;
pub mod patch_text;
pub mod paths;
pub mod read;
pub mod scan;
pub mod search_paths;
pub mod text;
pub mod write;

use std::path::Path;

use serde::{Deserialize, Serialize};

use crate::context::OperationContext;
use crate::errors::FsError;
use fsops::path_text;

#[derive(Debug, Deserialize)]
#[serde(tag = "op", rename_all = "snake_case")]
pub enum Request {
    ReadFile(read::ReadFileRequest),
    ReadFileBytes(read::ReadFileBytesRequest),
    /// A window of text that Core streams as input.
    TextWindow(read::TextWindowRequest),
    WriteFile(write::WriteFileRequest),
    EditFile(edit::EditFileRequest),
    HashlineEditFile(edit::HashlineEditFileRequest),
    ParsePatch(patch::ParsePatchRequest),
    ApplyPatch(patch::ApplyPatchRequest),
    Glob(glob::GlobRequest),
    Grep(grep::GrepRequest),
    /// Searches text that Core streams as input.
    GrepText(grep::GrepTextRequest),
    /// Lets a test see that a bug in one call leaves the others alone.
    #[cfg(debug_assertions)]
    Panic,
}

pub struct Reply {
    pub json: Vec<u8>,
    pub bytes: Vec<u8>,
}

/// The result for a file, with its real path once that is known. Core remembers by real path which
/// files were read, because several paths can lead to one file.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct FileReply<'a, T> {
    result: &'a T,
    #[serde(skip_serializing_if = "Option::is_none")]
    real_path: Option<String>,
}

impl Reply {
    pub fn for_file(file: Option<&Path>, result: &impl Serialize) -> Result<Self, FsError> {
        Self::for_file_with_bytes(file, result, Vec::new())
    }

    pub fn for_file_with_bytes(
        file: Option<&Path>,
        result: &impl Serialize,
        bytes: Vec<u8>,
    ) -> Result<Self, FsError> {
        let real_path = file.map(path_text);
        Self::with_bytes(&FileReply { result, real_path }, bytes)
    }

    pub fn json(value: &impl Serialize) -> Result<Self, FsError> {
        Self::with_bytes(value, Vec::new())
    }

    pub fn with_bytes(value: &impl Serialize, bytes: Vec<u8>) -> Result<Self, FsError> {
        let json = serde_json::to_vec(value)
            .map_err(|error| FsError::other("EPROTO", format!("invalid reply: {error}")))?;
        Ok(Self { json, bytes })
    }
}

pub fn handle(request: Request, context: &OperationContext) -> Result<Reply, FsError> {
    context.check_cancelled()?;
    match request {
        Request::ReadFile(request) => read::read_file(&request, context),
        Request::ReadFileBytes(request) => read::read_file_bytes(&request, context),
        Request::TextWindow(request) => read::text_window(&request, context),
        Request::WriteFile(request) => write::write_file(&request, context),
        Request::EditFile(request) => edit::edit_file(&request, context),
        Request::HashlineEditFile(request) => edit::hashline_edit_file(&request, context),
        Request::ParsePatch(request) => patch::parse_patch(&request),
        Request::ApplyPatch(request) => patch::apply_patch(&request, context),
        Request::Glob(request) => glob::glob(&request, context),
        Request::Grep(request) => grep::grep(&request, context),
        Request::GrepText(request) => grep::grep_text(&request, context),
        #[cfg(debug_assertions)]
        Request::Panic => std::thread::scope(|scope| {
            let worker = scope.spawn(|| panic!("a secret from a file"));
            worker.join().unwrap()
        }),
    }
}
