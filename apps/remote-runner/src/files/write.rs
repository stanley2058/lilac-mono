//! Writes a whole file.

use serde::{Deserialize, Serialize};

use super::Reply;
use super::access::Target;
use super::fsops::{read_all, sha256_hex, write_text};
use super::read::Failure;
use crate::context::OperationContext;
use crate::errors::FsError;

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WriteFileRequest {
    #[serde(flatten)]
    target: Target,
    content: String,
    overwrite: bool,
    expected_hash: Option<String>,
    create_parents: bool,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct Written<'a> {
    success: bool,
    resolved_path: &'a str,
    created: bool,
    overwritten: bool,
    file_hash: String,
}

pub fn write_file(
    request: &WriteFileRequest,
    context: &OperationContext,
) -> Result<Reply, FsError> {
    let path = &request.target.path;
    let failed = |error: FsError| Reply::for_file(None, &Failure::from_fs(path, error));
    let canonical = match request.target.resolve_for_writing("writeFile") {
        Ok(canonical) => canonical,
        Err(error) => return failed(error),
    };
    // Core hashes text, so the hash of a file that is not UTF-8 is that of its replacement text.
    let current_hash = match read_all(&canonical) {
        Ok(bytes) => Some(sha256_hex(String::from_utf8_lossy(&bytes).as_bytes())),
        Err(error) if error.code == "ENOENT" => None,
        Err(error) => return failed(error),
    };
    if let Some(refusal) = refuse(request, current_hash.as_deref()) {
        return Reply::for_file(None, &refusal);
    }
    let permit = context.start_write()?;
    let written = write_text(&canonical, &request.content, request.create_parents);
    drop(permit);
    if let Err(error) = written {
        return failed(error);
    }
    let result = Written {
        success: true,
        resolved_path: path,
        created: current_hash.is_none(),
        overwritten: current_hash.is_some(),
        file_hash: sha256_hex(request.content.as_bytes()),
    };
    Reply::for_file(Some(&canonical), &result)
}

fn refuse(request: &WriteFileRequest, current_hash: Option<&str>) -> Option<Failure> {
    let path = &request.target.path;
    let expected = request
        .expected_hash
        .as_deref()
        .filter(|hash| !hash.is_empty());
    let Some(current) = current_hash else {
        return expected
            .map(|_| Failure::new(path, "NOT_FOUND", format!("File does not exist: {path}")));
    };
    if !request.overwrite {
        return Some(Failure::new(
            path,
            "FILE_EXISTS",
            format!("File already exists: {path}. Set overwrite=true to overwrite it."),
        ));
    }
    if expected.is_some_and(|expected| expected != current) {
        return Some(
            Failure::new(
                path,
                "HASH_MISMATCH",
                format!("File has changed since last read: {path}"),
            )
            .with_current_hash(current),
        );
    }
    None
}
