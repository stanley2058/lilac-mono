//! Parses workflow sources for Core. `../../../src/workflow/workflow-parser.ts` is the only caller.

mod call_sites;
mod definition;
mod host_calls;
mod tree;
mod value;

use std::ffi::{CString, c_char};

use serde::Serialize;
use tsrs_core::arena::Region;
use tsrs_core::stringutil::decode_js_string_rune;

const HOST_CALLS: [&str; 6] = [
    "agent",
    "parallel",
    "pipeline",
    "phase",
    "waitForReply",
    "sleep",
];

fn is_host_call(name: &str) -> bool {
    HOST_CALLS.contains(&name)
}

/// The names that a run method can take from its context.
fn is_context_name(name: &str) -> bool {
    name == "args" || is_host_call(name)
}

/// The parser recurses once per nesting level, and a level takes at least one byte of source. This much
/// stack per byte cannot overflow. The system provides only the part that a source uses.
const STACK_BYTES_PER_SOURCE_BYTE: usize = 4 << 10;
const MIN_STACK_BYTES: usize = 1 << 20;

/// # Safety
///
/// `source` points to `length` readable bytes.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn read_workflow_definition(source: *const u8, length: usize) -> *mut c_char {
    // SAFETY: the caller promises it.
    let source = unsafe { std::slice::from_raw_parts(source, length) };
    answer(source, |text| Ok(definition::read(text)))
}

/// # Safety
///
/// `source` points to `length` readable bytes.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn locate_workflow_call_sites(
    source: *const u8,
    length: usize,
) -> *mut c_char {
    // SAFETY: the caller promises it.
    let source = unsafe { std::slice::from_raw_parts(source, length) };
    answer(source, call_sites::locate)
}

/// # Safety
///
/// `answer` comes from this library and is freed once.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn free_workflow_answer(answer: *mut c_char) {
    // SAFETY: the caller promises it.
    drop(unsafe { CString::from_raw(answer) });
}

/// JSON of the form `{ "Ok": ... }` or `{ "Err": "..." }`.
fn answer<T: Serialize>(source: &[u8], read: fn(&str) -> Result<T, String>) -> *mut c_char {
    let parse = || {
        let text = String::from_utf8_lossy(source);
        let region = Region::new_scratch(1 << 16);
        let _scope = region.enter();
        serde_json::to_string(&read(&text))
            .map(|json| escape_surrogates(&json))
            .map_err(|error| error.to_string())
    };
    let stack = MIN_STACK_BYTES + source.len() * STACK_BYTES_PER_SOURCE_BYTE;
    let parsed = std::thread::scope(|scope| {
        let thread = std::thread::Builder::new()
            .stack_size(stack)
            .spawn_scoped(scope, parse)
            .map_err(|error| error.to_string())?;
        thread
            .join()
            .unwrap_or_else(|_| Err("it stopped unexpectedly".to_owned()))
    });
    let json = parsed.unwrap_or_else(|error| {
        let error = format!("The workflow parser failed: {error}");
        serde_json::json!({ "Err": error }).to_string()
    });
    CString::new(json)
        .expect("JSON escapes control characters")
        .into_raw()
}

/// A JavaScript string can hold half of a surrogate pair and a Rust string cannot, so the compiler encodes
/// one with reserved characters. JSON has an escape for it.
fn escape_surrogates(json: &str) -> String {
    let mut escaped = String::with_capacity(json.len());
    let mut rest = json;
    while !rest.is_empty() {
        let (code, bytes) = decode_js_string_rune(rest);
        match u32::try_from(code).ok().and_then(char::from_u32) {
            Some(character) => escaped.push(character),
            None => escaped.push_str(&format!("\\u{code:04x}")),
        }
        rest = &rest[bytes..];
    }
    escaped
}
