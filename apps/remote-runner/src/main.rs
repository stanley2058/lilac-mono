//! `lilac-remote` runs commands and file operations for Lilac Core, on Core's own host and on SSH
//! hosts.

mod context;
mod errors;
mod files;
mod frame;
mod panics;
mod process;
mod serve;
mod supervise;

use std::process::ExitCode;
use std::time::Duration;

const EXIT_USAGE: u8 = 70;

fn main() -> ExitCode {
    panics::install_hook();
    let args: Vec<String> = std::env::args().skip(1).collect();
    let args: Vec<&str> = args.iter().map(String::as_str).collect();
    match args[..] {
        ["serve"] => serve::serve(None),
        ["serve", "--liveness-ms", limit] => match limit.parse() {
            Ok(limit) => serve::serve(Some(Duration::from_millis(limit))),
            Err(_) => usage(),
        },
        ["supervise"] => supervise::run(),
        ["--version"] => {
            println!("lilac-remote {}", env!("CARGO_PKG_VERSION"));
            ExitCode::SUCCESS
        }
        _ => usage(),
    }
}

fn usage() -> ExitCode {
    eprintln!("usage: lilac-remote serve [--liveness-ms <ms>] | --version");
    ExitCode::from(EXIT_USAGE)
}
