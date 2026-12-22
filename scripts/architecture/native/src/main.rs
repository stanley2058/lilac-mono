//! Judges the architecture and syntax rules of the workspaces in the request on standard input, and
//! writes the outcomes to standard output. `../native.ts` is the only caller.

mod cache;
mod calls;
mod captures;
mod closed_unions;
mod codec_registries;
mod consumers;
mod cx;
mod deprecated;
mod disk;
mod driver;
mod event_delivery;
mod exceptions;
mod external_protocols;
mod host;
mod identity;
mod infrastructure;
mod load;
mod model;
mod ownership;
mod paths;
mod persisted_codecs;
mod registrations;
mod registry;
mod result_boundaries;
mod result_branches;
mod result_contracts;
mod result_matches;
mod sqlite;
mod survey;
mod symbols;
mod syntax;
mod ts;
mod types;
mod union_maps;
mod unknown;

use std::io::{Read, Write};
use std::os::fd::{FromRawFd, OwnedFd};
use std::sync::Arc;

use serde_json::value::RawValue;

use cache::{Cache, Fresh};
use disk::{Disk, WorkspaceDisk};
use host::ParsedFiles;
use model::{Analysis, Finding, Outcome, Policy, Request, Response, SyntaxOutcome};

#[global_allocator]
static ALLOCATOR: mimalloc_safe::MiMalloc = mimalloc_safe::MiMalloc;

/// The checker recurses through deeply nested types.
const STACK_BYTES: usize = 512 << 20;

/// Source a checker should judge before another one is worth the shared types it checks again.
const BYTES_PER_CHECKER: usize = 512 << 10;

struct Judged {
    request: String,
    outcome: Outcome,
    /// What decided the outcome, unless the cache gave it.
    disk: Option<Arc<WorkspaceDisk>>,
}

fn main() {
    // Gives files that import each other to the same checker, and expands types and the members of
    // declaration files on first use.
    tsrs_core::fast::set_enabled(true);
    tsrs_compiler::enable_lazy_dts();
    let mut input = Vec::new();
    std::io::stdin()
        .read_to_end(&mut input)
        .expect("the request is readable");
    let request: Request = serde_json::from_slice(&input).expect("the request matches the model");
    let disk: &'static Disk = Box::leak(Box::new(Disk::new()));
    let cache = request
        .cache_file
        .as_deref()
        .map(Cache::read)
        .unwrap_or_default();
    let (judged, syntax) = std::thread::scope(|scope| {
        let syntax = scope.spawn(|| scan_syntax(&request));
        let judged = judge(&request, &cache, disk);
        (judged, syntax.join().expect("the scan reports its panics"))
    });
    let response = Response {
        outcomes: judged.iter().map(|judged| &judged.outcome).collect(),
        syntax,
    };
    let output = serde_json::to_vec(&response).expect("outcomes are serializable");
    let mut stdout = std::io::stdout().lock();
    stdout
        .write_all(&output)
        .and_then(|()| stdout.flush())
        .expect("the runner reads the outcomes");
    // The kernel takes about 0.1 seconds to free the memory of this process, and would close the
    // output only after that. Closing it first lets the runner continue meanwhile.
    for stream in [1, 2] {
        // SAFETY: nothing uses standard output or standard error after this.
        drop(unsafe { OwnedFd::from_raw_fd(stream) });
    }
    if let Some(file) = request.cache_file.as_deref() {
        store(&cache, file, &judged, disk);
    }
    // Exiting here skips freeing the compiler's arenas.
    std::process::exit(0);
}

fn scan_syntax(request: &Request) -> Option<SyntaxOutcome> {
    let policy = request.syntax.as_ref()?;
    let root = std::path::Path::new(&request.repository_root);
    Some(match syntax::scan(root, policy) {
        Ok(findings) => SyntaxOutcome::Findings { findings },
        Err(error) => SyntaxOutcome::Failure { error },
    })
}

fn store(cache: &Cache, file: &std::path::Path, judged: &[Judged], disk: &Disk) {
    let mut reused: Vec<&str> = Vec::new();
    let mut fresh: Vec<Fresh> = Vec::new();
    for judged in judged {
        let Outcome::Findings { findings } = &judged.outcome else {
            continue;
        };
        match &judged.disk {
            None => reused.push(&judged.request),
            Some(disk) => fresh.push(Fresh {
                request: &judged.request,
                disk,
                findings,
            }),
        }
    }
    if fresh.is_empty() {
        return;
    }
    // Without a cache the next run takes longer and answers the same.
    let _ = cache.write(file, &reused, &fresh, disk);
}

fn judge(request: &Request, cache: &Cache, disk: &'static Disk) -> Vec<Judged> {
    let threads = std::thread::available_parallelism().map_or(1, std::num::NonZero::get);
    let checkers = |bytes: usize| {
        request
            .checkers
            .unwrap_or_else(|| bytes.div_ceil(BYTES_PER_CHECKER).clamp(1, threads))
    };
    let policy: &'static Policy = leak(request.policy);
    let parsed_files: &'static ParsedFiles = Box::leak(Box::new(ParsedFiles::new()));
    let analyze = |analysis: &RawValue, disk: &Arc<WorkspaceDisk>| {
        let region = tsrs_core::arena::Region::new_scratch(1 << 20);
        let _scope = region.enter();
        let outcome = driver::analyze_workspace(
            &request.repository_root,
            policy,
            leak::<Analysis>(analysis),
            parsed_files,
            disk,
            checkers,
        );
        std::mem::forget(region.clone());
        outcome
    };
    std::thread::scope(|scope| {
        let running: Vec<_> = request
            .analyses
            .iter()
            .map(|&analysis| {
                let key = cache::digest([
                    request.repository_root.as_str(),
                    request.policy.get(),
                    analysis.get(),
                ]);
                let asked = key.clone();
                let work = move || {
                    if let Some(findings) = cache.findings(&asked, disk) {
                        return (Ok(findings.to_vec()), None);
                    }
                    let disk = WorkspaceDisk::new(disk);
                    (analyze(analysis, &disk), Some(disk))
                };
                let thread = std::thread::Builder::new()
                    .stack_size(STACK_BYTES)
                    .spawn_scoped(scope, work)
                    .expect("the system can start a thread");
                (key, thread)
            })
            .collect();
        running
            .into_iter()
            .map(|(request, thread)| {
                let (result, disk) = thread.join().unwrap_or_else(|_| {
                    let error = "The architecture analyzer panicked.";
                    (Err(error.to_owned()), None)
                });
                Judged {
                    request,
                    outcome: outcome(result),
                    disk,
                }
            })
            .collect()
    })
}

fn leak<T: serde::de::DeserializeOwned>(text: &RawValue) -> &'static T {
    Box::leak(Box::new(
        serde_json::from_str(text.get()).expect("the request matches the model"),
    ))
}

fn outcome(result: Result<Vec<Finding>, String>) -> Outcome {
    match result {
        Ok(findings) => Outcome::Findings { findings },
        Err(error) => Outcome::Failure { error },
    }
}
