//! A bug in one call must not end the others. A panic in the thread of a call becomes the call's
//! error. A panic anywhere else, also in a thread that passes on output, ends the process, because
//! Core would otherwise wait forever or take part of the output for all of it.

use std::io::Write;
use std::panic::{AssertUnwindSafe, catch_unwind};
use std::sync::Mutex;

use crate::errors::FsError;

#[cfg(panic = "abort")]
compile_error!("the runner needs `panic = \"unwind\"` to contain a panic in one call");

/// The code of a call that ended in a panic. Core knows it, because a write can have done a part.
pub const INTERNAL_ERROR: &str = "EINTERNAL";

static LAST_PLACE: Mutex<Option<String>> = Mutex::new(None);

/// Names the place only, because the message of a panic can quote a file.
pub fn install_hook() {
    std::panic::set_hook(Box::new(|panic| {
        let Some(place) = panic.location().map(ToString::to_string) else {
            return;
        };
        warn(&format!("internal error at {place}"));
        // A library that joins its threads panics again in its own code.
        if place.starts_with("src/") {
            *last_place() = Some(place);
        }
    }));
}

/// `eprintln!` panics when nobody reads stderr anymore, which is when a session ends.
pub fn warn(message: &str) {
    let _ = writeln!(std::io::stderr(), "lilac-remote: {message}");
}

pub fn contain<T>(call: impl FnOnce() -> Result<T, FsError>) -> Result<T, FsError> {
    catch_unwind(AssertUnwindSafe(call)).unwrap_or_else(|_| {
        let place = last_place().take();
        let place = place
            .map(|place| format!(" at {place}"))
            .unwrap_or_default();
        Err(FsError::other(
            INTERNAL_ERROR,
            format!("The runner hit an internal error{place}"),
        ))
    })
}

fn last_place() -> std::sync::MutexGuard<'static, Option<String>> {
    LAST_PLACE
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// For a thread whose panic `contain` does not catch.
pub struct AbortOnPanic;

impl Drop for AbortOnPanic {
    fn drop(&mut self) {
        if std::thread::panicking() {
            std::process::abort();
        }
    }
}
