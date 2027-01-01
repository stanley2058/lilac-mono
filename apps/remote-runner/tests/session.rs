//! Talks to `lilac-remote serve` the way Core does.

use std::io::{BufRead, BufReader, Read, Write};
use std::os::fd::OwnedFd;
use std::os::unix::net::UnixStream;
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, ChildStdout, Command, ExitStatus, Stdio};
use std::sync::atomic::{AtomicU32, Ordering};
use std::time::{Duration, Instant};

use serde_json::{Value, json};
use sha2::{Digest, Sha256};

const MAGIC: &[u8] = b"\0lilac-remote-session\n";
const WINDOW_BYTES: usize = 1024 * 1024;

const REQUEST: u8 = 1;
const CANCEL: u8 = 4;
const ACK: u8 = 5;
const PING: u8 = 6;
const TERMINATE: u8 = 7;
const KILL: u8 = 8;
const RELEASE: u8 = 9;

const HELLO: u8 = 64;
const REPLY_PART: u8 = 65;
const REPLY_END: u8 = 66;
const STARTED: u8 = 67;
const STDOUT: u8 = 68;
const STDERR: u8 = 69;
const STDOUT_END: u8 = 70;
const STDERR_END: u8 = 71;
const EXIT: u8 = 72;
const PONG: u8 = 73;

/// Starts the second sleep outside the command's process group, the way a daemonizing command
/// would. macOS has no `setsid` command and no subreaper, so there the runner cannot catch an
/// escaped process and the sleep stays in the group.
#[cfg(target_os = "linux")]
const DETACH: &str = "setsid ";
#[cfg(not(target_os = "linux"))]
const DETACH: &str = "";

struct Frame {
    kind: u8,
    id: u32,
    payload: Vec<u8>,
}

struct Runner {
    child: Child,
    input: Option<ChildStdin>,
    output: BufReader<ChildStdout>,
    next_id: u32,
}

#[derive(Debug)]
struct Finished {
    code: Option<i32>,
    signal: Option<String>,
    stdout: String,
    stderr: String,
}

impl Runner {
    fn start(args: &[&str]) -> Self {
        let mut command = Command::new(env!("CARGO_BIN_EXE_lilac-remote"));
        command.arg("serve").args(args);
        Self::start_command(command)
    }

    fn start_command(mut command: Command) -> Self {
        let mut child = command
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()
            .expect("runner starts");
        let input = child.stdin.take();
        let mut output = BufReader::new(child.stdout.take().expect("stdout is piped"));
        let mut magic = [0u8; MAGIC.len()];
        output
            .read_exact(&mut magic)
            .expect("the session starts with its magic");
        assert_eq!(magic, MAGIC);
        let mut runner = Self {
            child,
            input,
            output,
            next_id: 1,
        };
        assert_eq!(runner.expect_frame().kind, HELLO);
        runner
    }

    fn send(&mut self, kind: u8, id: u32, payload: &[u8]) {
        let mut frame = (payload.len() as u32).to_be_bytes().to_vec();
        frame.push(kind);
        frame.extend_from_slice(&id.to_be_bytes());
        frame.extend_from_slice(payload);
        let input = self.input.as_mut().expect("the session is open");
        input.write_all(&frame).expect("frame is written");
    }

    fn read_frame(&mut self) -> Option<Frame> {
        let mut header = [0u8; 9];
        self.output.read_exact(&mut header).ok()?;
        let mut payload = vec![0u8; u32::from_be_bytes(header[..4].try_into().unwrap()) as usize];
        self.output.read_exact(&mut payload).ok()?;
        Some(Frame {
            kind: header[4],
            id: u32::from_be_bytes(header[5..].try_into().unwrap()),
            payload,
        })
    }

    fn expect_frame(&mut self) -> Frame {
        self.read_frame().expect("the session is open")
    }

    fn request(&mut self, request: Value) -> u32 {
        let id = self.next_id;
        self.next_id += 1;
        self.send(REQUEST, id, request.to_string().as_bytes());
        id
    }

    /// The runner's error for a request that did not succeed.
    fn failure(&mut self, id: u32) -> Value {
        self.reply(id)["error"].clone()
    }

    fn reply(&mut self, id: u32) -> Value {
        let mut reply = Vec::new();
        loop {
            let frame = self.expect_frame();
            assert_eq!(frame.id, id);
            match frame.kind {
                REPLY_PART => reply.extend(frame.payload),
                REPLY_END => break,
                kind => panic!("unexpected frame {kind}"),
            }
        }
        let length = u32::from_be_bytes(reply[..4].try_into().unwrap()) as usize;
        serde_json::from_slice(&reply[4..4 + length]).unwrap()
    }

    fn spawn(&mut self, request: Value) -> u32 {
        let id = self.request(request);
        let frame = self.expect_frame();
        assert_eq!((frame.kind, frame.id), (STARTED, id));
        id
    }

    /// Reads until the command and both of its streams ended, and lets the runner send all of it.
    fn finish(&mut self, id: u32) -> Finished {
        let mut finished = Finished {
            code: None,
            signal: None,
            stdout: String::new(),
            stderr: String::new(),
        };
        let mut open = 3;
        while open > 0 {
            let frame = self.expect_frame();
            assert_eq!(frame.id, id);
            match frame.kind {
                STDOUT => finished.stdout += &String::from_utf8_lossy(&frame.payload),
                STDERR => finished.stderr += &String::from_utf8_lossy(&frame.payload),
                STDOUT_END | STDERR_END => open -= 1,
                EXIT => {
                    let exit: Value = serde_json::from_slice(&frame.payload).unwrap();
                    finished.code = exit["code"].as_i64().map(|code| code as i32);
                    finished.signal = exit["signal"].as_str().map(str::to_string);
                    open -= 1;
                }
                kind => panic!("unexpected frame {kind}"),
            }
            if matches!(frame.kind, STDOUT | STDERR) {
                self.acknowledge(id, frame.kind, frame.payload.len());
            }
        }
        finished
    }

    fn acknowledge(&mut self, id: u32, kind: u8, bytes: usize) {
        let mut payload = vec![kind - STDOUT];
        payload.extend_from_slice(&(bytes as u32).to_be_bytes());
        self.send(ACK, id, &payload);
    }

    fn disconnect(mut self) -> ExitStatus {
        drop(self.input.take());
        self.wait()
    }

    fn wait(mut self) -> ExitStatus {
        let _ = std::io::copy(&mut self.output, &mut std::io::sink());
        self.child.wait().expect("runner exits")
    }
}

/// What Core sends for a command on an SSH host.
fn script(script: &str) -> Value {
    json!({
        "op": "spawn",
        "args": ["bash", "--noprofile", "--norc"],
        "script": script,
        "env": {},
        "inheritEnv": true,
        "killTree": true,
    })
}

fn with(mut request: Value, field: &str, value: Value) -> Value {
    request[field] = value;
    request
}

// A zombie still answers signal 0, so both checks read the process state instead.
#[cfg(target_os = "linux")]
fn process_exists(pid: i32) -> bool {
    match std::fs::read_to_string(format!("/proc/{pid}/stat")) {
        Ok(stat) => !stat
            .rsplit_once(')')
            .is_some_and(|(_, rest)| rest.trim_start().starts_with('Z')),
        Err(_) => false,
    }
}

#[cfg(not(target_os = "linux"))]
fn process_exists(pid: i32) -> bool {
    let output = Command::new("ps")
        .args(["-o", "stat=", "-p", &pid.to_string()])
        .output()
        .expect("ps runs");
    let state = String::from_utf8_lossy(&output.stdout);
    let state = state.trim();
    !state.is_empty() && !state.starts_with('Z')
}

fn wait_until(what: &str, done: impl Fn() -> bool) {
    let deadline = Instant::now() + Duration::from_secs(10);
    while !done() {
        assert!(Instant::now() < deadline, "{what} never happened");
        std::thread::sleep(Duration::from_millis(5));
    }
}

fn read_pids(path: &Path) -> Vec<i32> {
    wait_until("the pid file", || {
        std::fs::read_to_string(path).is_ok_and(|text| text.ends_with('\n'))
    });
    std::fs::read_to_string(path)
        .unwrap()
        .split_whitespace()
        .map(|pid| pid.parse().unwrap())
        .collect()
}

fn kill(pid: i32) {
    let _ = Command::new("kill").arg(pid.to_string()).status();
}

struct TempDir(PathBuf);

impl TempDir {
    fn new() -> Self {
        static NEXT: AtomicU32 = AtomicU32::new(0);
        let name = format!(
            "lilac-session-test-{}-{}",
            std::process::id(),
            NEXT.fetch_add(1, Ordering::SeqCst)
        );
        let path = std::env::temp_dir().join(name);
        std::fs::create_dir_all(&path).unwrap();
        Self(std::fs::canonicalize(path).unwrap())
    }

    fn join(&self, name: &str) -> PathBuf {
        self.0.join(name)
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

/// A command that ignores SIGTERM and has a child inside and one outside its process group.
fn stubborn(pids: &Path) -> Value {
    script(&format!(
        "trap '' TERM; sleep 300 & a=$!; {DETACH}sleep 301 & echo \"$a $!\" > {}; wait",
        pids.display()
    ))
}

#[test]
fn passes_output_and_exit_code_through() {
    let mut runner = Runner::start(&[]);
    let id = runner.spawn(script("echo out; echo err >&2; exit 7"));
    let finished = runner.finish(id);
    assert_eq!(finished.code, Some(7));
    assert_eq!(finished.stdout, "out\n");
    assert_eq!(finished.stderr, "err\n");

    let id = runner.spawn(script("kill -KILL $$"));
    assert_eq!(runner.finish(id).signal.as_deref(), Some("SIGKILL"));
}

#[test]
fn runs_in_the_requested_cwd_and_expands_home() {
    let dir = TempDir::new();
    let mut command = Command::new(env!("CARGO_BIN_EXE_lilac-remote"));
    command.arg("serve").env("HOME", &dir.0);
    std::fs::create_dir(dir.join("sub")).unwrap();
    let mut runner = Runner::start_command(command);
    for (cwd, expected) in [
        (dir.0.to_str().unwrap(), dir.0.clone()),
        ("~", dir.0.clone()),
        ("~/sub", dir.join("sub")),
    ] {
        let id = runner.spawn(with(script("pwd -P"), "cwd", json!(cwd)));
        assert_eq!(
            runner.finish(id).stdout.trim_end(),
            expected.to_str().unwrap()
        );
    }
}

#[test]
fn says_whether_the_cwd_or_the_program_is_missing() {
    let dir = TempDir::new();
    std::fs::write(dir.join("file"), "").unwrap();
    let mut runner = Runner::start(&[]);
    let file = dir.join("file");
    for (request, code) in [
        (
            with(script("true"), "cwd", json!("/definitely/not/a/dir")),
            "cwd:ENOENT",
        ),
        (with(script("true"), "cwd", json!(file)), "cwd:ENOTDIR"),
        (
            with(script("true"), "args", json!(["definitely-no-program"])),
            "spawn:ENOENT",
        ),
    ] {
        let id = runner.request(request);
        assert_eq!(runner.failure(id)["code"], code);
    }
}

#[test]
fn gives_the_command_an_empty_stdin_and_the_requested_environment() {
    let mut runner = Runner::start(&[]);
    let request = with(
        script("cat; echo \"$GREETING ${HOME:+home}\""),
        "env",
        json!({"GREETING": "hi"}),
    );
    let id = runner.spawn(request.clone());
    assert_eq!(runner.finish(id).stdout, "hi home\n");

    let path = std::env::var("PATH").unwrap();
    let request = with(request, "env", json!({"GREETING": "hi", "PATH": path}));
    let id = runner.spawn(with(request, "inheritEnv", json!(false)));
    assert_eq!(runner.finish(id).stdout, "hi \n");
}

#[test]
fn a_disconnect_ends_an_unfinished_command_and_its_descendants() {
    let dir = TempDir::new();
    let pids = dir.join("pids");
    let mut runner = Runner::start(&[]);
    runner.spawn(stubborn(&pids));
    let recorded = read_pids(&pids);
    assert_eq!(recorded.len(), 2);
    let started = Instant::now();
    assert!(runner.disconnect().success());
    assert!(started.elapsed() < Duration::from_secs(5));
    for pid in recorded {
        assert!(!process_exists(pid), "process {pid} survived");
    }
}

#[test]
fn terminate_ends_a_command_that_ignores_sigterm() {
    let dir = TempDir::new();
    let pids = dir.join("pids");
    let mut runner = Runner::start(&[]);
    let id = runner.spawn(stubborn(&pids));
    let recorded = read_pids(&pids);
    runner.send(TERMINATE, id, &[]);
    assert_eq!(runner.finish(id).signal.as_deref(), Some("SIGKILL"));
    for pid in recorded {
        assert!(!process_exists(pid), "process {pid} survived");
    }
}

#[test]
fn kill_ends_a_command_and_its_descendants_at_once() {
    let dir = TempDir::new();
    let pids = dir.join("pids");
    let mut runner = Runner::start(&[]);
    let id = runner.spawn(stubborn(&pids));
    let recorded = read_pids(&pids);
    let started = Instant::now();
    runner.send(KILL, id, &[]);
    assert_eq!(runner.finish(id).signal.as_deref(), Some("SIGKILL"));
    assert!(started.elapsed() < Duration::from_secs(2));
    for pid in recorded {
        assert!(!process_exists(pid), "process {pid} survived");
    }
}

#[test]
fn a_command_that_core_gives_up_ends() {
    let dir = TempDir::new();
    let pids = dir.join("pids");
    let mut runner = Runner::start(&[]);
    let id = runner.spawn(script(&format!(
        "echo $$ > {}; exec sleep 300",
        pids.display()
    )));
    let recorded = read_pids(&pids);
    runner.send(RELEASE, id, &[]);
    wait_until("the end of the command", || !process_exists(recorded[0]));
}

#[test]
fn a_finished_command_keeps_what_it_left_running() {
    let dir = TempDir::new();
    let pids = dir.join("pids");
    let daemons = format!(
        "nohup sleep 300 >/dev/null 2>&1 & a=$!; {DETACH}sleep 301 >/dev/null 2>&1 & echo \"$a $!\" > {}",
        pids.display()
    );
    let mut runner = Runner::start(&[]);
    let released = runner.spawn(script(&daemons));
    assert_eq!(runner.finish(released).code, Some(0));
    let kept = read_pids(&pids);
    runner.send(RELEASE, released, &[]);

    std::fs::remove_file(&pids).unwrap();
    let unreleased = runner.spawn(script(&daemons));
    assert_eq!(runner.finish(unreleased).code, Some(0));
    let also_kept = read_pids(&pids);
    assert!(runner.disconnect().success());

    for pid in kept.into_iter().chain(also_kept) {
        assert!(process_exists(pid), "process {pid} ended");
        kill(pid);
    }
}

/// A service manager signals the runner and every supervisor at once.
#[test]
fn sigterm_ends_the_session_and_its_commands() {
    let dir = TempDir::new();
    let mut runner = Runner::start(&[]);
    runner.spawn(stubborn(&dir.join("pids")));
    let pids = read_pids(&dir.join("pids"));
    let runner_pid = runner.child.id();
    let supervisors = Command::new("pgrep")
        .args(["-P", &runner_pid.to_string()])
        .output()
        .expect("pgrep runs");
    for pid in String::from_utf8(supervisors.stdout).unwrap().lines() {
        kill(pid.parse().unwrap());
    }
    kill(runner_pid as i32);
    runner.child.wait().unwrap();
    wait_until("the command's end", || {
        !pids.iter().copied().any(process_exists)
    });
}

#[test]
fn a_command_gets_the_usual_signal_handling() {
    let mut runner = Runner::start(&[]);
    let id = runner.spawn(script("kill -TERM $$; echo survived"));
    let finished = runner.finish(id);
    assert_eq!(finished.signal.as_deref(), Some("SIGTERM"));
    assert_eq!(finished.stdout, "");
}

#[test]
fn a_killed_runner_takes_its_commands_with_it() {
    let dir = TempDir::new();
    let pids = dir.join("pids");
    let mut runner = Runner::start(&[]);
    runner.spawn(stubborn(&pids));
    let recorded = read_pids(&pids);
    runner.child.kill().unwrap();
    wait_until("the end of the command", || {
        !recorded.iter().copied().any(process_exists)
    });
}

#[test]
fn ends_after_core_was_silent_for_too_long() {
    let dir = TempDir::new();
    let pids = dir.join("pids");
    let mut runner = Runner::start(&["--liveness-ms", "2000"]);
    runner.spawn(script(&format!(
        "echo $$ > {}; exec sleep 300",
        pids.display()
    )));
    let recorded = read_pids(&pids);
    let started = Instant::now();
    while started.elapsed() < Duration::from_millis(2500) {
        runner.send(PING, 0, &[]);
        assert_eq!(runner.expect_frame().kind, PONG);
        std::thread::sleep(Duration::from_millis(50));
    }
    // The session's stdin stays open.
    let input = runner.input.take();
    assert!(runner.wait().success());
    drop(input);
    assert!(!process_exists(recorded[0]));
}

#[test]
fn sends_no_more_output_than_core_has_room_for() {
    let mut runner = Runner::start(&[]);
    let total = 3 * WINDOW_BYTES;
    let id = runner.spawn(script(&format!("head -c {total} /dev/zero")));
    let mut received = 0;
    while received < WINDOW_BYTES {
        let frame = runner.expect_frame();
        if frame.kind == STDOUT {
            received += frame.payload.len();
        }
    }
    assert_eq!(received, WINDOW_BYTES);

    // A blocked command does not hold up others.
    let other = runner.request(script("echo other"));
    let mut open = 4;
    while open > 0 {
        let frame = runner.expect_frame();
        if frame.id == id {
            assert_ne!(frame.kind, STDOUT, "output came without room for it");
            continue;
        }
        assert_eq!(frame.id, other);
        open -= u8::from(frame.kind != STDOUT);
    }

    runner.acknowledge(id, STDOUT, received);
    received += runner.finish(id).stdout.len();
    assert_eq!(received, total);
}

#[test]
fn gives_the_script_private_copies_of_its_files() {
    let temp = TempDir::new();
    let mut command = Command::new(env!("CARGO_BIN_EXE_lilac-remote"));
    command.arg("serve").env("TMPDIR", &temp.0);
    let mut runner = Runner::start_command(command);
    let path = "/data/on/core/value";
    let request = with(
        script(&format!("cat {path}; echo; echo {path}; ls -l {path}")),
        "files",
        json!([{ "path": path, "content": "s3cret" }]),
    );
    let id = runner.spawn(request);
    let finished = runner.finish(id);
    let lines: Vec<&str> = finished.stdout.lines().collect();
    assert_eq!(lines[0], "s3cret");
    assert!(lines[1].starts_with(temp.0.to_str().unwrap()), "{lines:?}");
    assert!(lines[2].starts_with("-rw-------"), "{lines:?}");
    runner.send(RELEASE, id, &[]);
    wait_until("the removal of the files", || {
        std::fs::read_dir(&temp.0).unwrap().count() == 0
    });
}

/// Writes past the first block fail with EFBIG, the way they fail on a full disk.
fn with_small_files(temp: &TempDir) -> Command {
    let mut command = Command::new("bash");
    command
        .args(["-c", "trap '' XFSZ; ulimit -f 1; exec \"$0\" serve"])
        .arg(env!("CARGO_BIN_EXE_lilac-remote"))
        .env("TMPDIR", &temp.0);
    command
}

#[test]
fn removes_a_command_file_it_could_not_finish_writing() {
    let temp = TempDir::new();
    let mut runner = Runner::start_command(with_small_files(&temp));
    let id = runner.request(script(&"#".repeat(8192)));
    assert_eq!(runner.failure(id)["code"], "spawn:EFBIG");
    assert_eq!(std::fs::read_dir(&temp.0).unwrap().count(), 0);
}

#[test]
fn rejects_an_unknown_request_and_keeps_the_session() {
    let mut runner = Runner::start(&[]);
    let id = runner.request(json!({ "op": "nope" }));
    let failure = runner.failure(id);
    assert_eq!(failure["code"], "EPROTO");
    assert!(
        failure["message"]
            .as_str()
            .unwrap()
            .contains("invalid request")
    );
    let id = runner.spawn(script("echo still here"));
    assert_eq!(runner.finish(id).stdout, "still here\n");
}

#[cfg(debug_assertions)]
#[test]
fn a_bug_in_one_call_leaves_the_others_alone() {
    let temp = TempDir::new();
    let release = temp.join("release");
    let mut runner = Runner::start(&[]);
    let command = runner.spawn(script(&format!(
        "until [ -e {} ]; do sleep 0.01; done; echo survived",
        release.display()
    )));
    let broken = runner.request(json!({ "op": "panic" }));
    let failure = runner.failure(broken);
    assert_eq!(failure["code"], "EINTERNAL");
    let message = failure["message"].as_str().unwrap();
    assert!(
        message.starts_with("The runner hit an internal error at src/files/mod.rs:"),
        "{message}"
    );
    std::fs::write(release, "").unwrap();
    assert_eq!(runner.finish(command).stdout, "survived\n");
    let next = runner.request(json!({ "op": "parse_patch", "patchText": "" }));
    assert!(runner.reply(next)["value"].is_object());
}

#[test]
fn a_regex_edit_waits_for_the_matches_that_core_finds() {
    let dir = TempDir::new();
    let file = dir.join("a.txt");
    let content = "key=1\r\n";
    std::fs::write(&file, content).unwrap();
    let hash: String = Sha256::digest(content.as_bytes())
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect();
    let edit = |search: Value| {
        json!({
            "op": "edit_file",
            "path": file,
            "denyPaths": [],
            "expectedHash": hash,
            "edits": [{
                "target": "\\d",
                "newText": "2",
                "matching": "regex",
                "search": search,
            }],
        })
    };
    let mut runner = Runner::start(&[]);
    let id = runner.request(edit(Value::Null));
    assert_eq!(
        runner.reply(id)["value"]["result"],
        json!({ "searchForEdit": 0 })
    );
    let found = json!({ "count": 1, "changes": [{ "start": 4, "end": 5, "text": "2" }] });
    let id = runner.request(edit(found));
    assert_eq!(runner.reply(id)["value"]["result"]["success"], true);
    assert_eq!(std::fs::read_to_string(&file).unwrap(), "key=2\r\n");
}

#[test]
fn a_command_cancelled_before_its_start_never_runs() {
    let dir = TempDir::new();
    let mut runner = Runner::start(&[]);
    let mut prevented = 0;
    for attempt in 0..20 {
        let ran = dir.join(&format!("ran-{attempt}"));
        let id = runner.request(script(&format!("echo ran > {}", ran.display())));
        runner.send(CANCEL, id, &[]);
        let first = runner.expect_frame();
        assert_eq!(first.id, id);
        if first.kind == STARTED {
            runner.finish(id);
            runner.send(RELEASE, id, &[]);
            continue;
        }
        assert_eq!(first.kind, REPLY_PART);
        assert!(String::from_utf8_lossy(&first.payload).contains("ABORT_ERR"));
        assert_eq!(runner.expect_frame().kind, REPLY_END);
        assert!(!ran.exists());
        prevented += 1;
    }
    assert!(prevented > 0);
}

#[test]
fn a_cancellation_that_crosses_the_start_ends_the_command() {
    let mut runner = Runner::start(&[]);
    let id = runner.spawn(script("sleep 300"));
    runner.send(CANCEL, id, &[]);
    assert_eq!(runner.finish(id).signal.as_deref(), Some("SIGTERM"));
}

#[test]
fn the_end_of_one_session_leaves_the_commands_of_another() {
    let dir = TempDir::new();
    let gate = dir.join("gate");
    let mut first = Runner::start(&[]);
    let mut second = Runner::start(&[]);
    first.spawn(script("sleep 300"));
    let id = second.spawn(script(&format!(
        "until [ -e {} ]; do sleep 0.02; done; echo finished",
        gate.display()
    )));
    assert!(first.disconnect().success());
    std::fs::write(&gate, "").unwrap();
    let finished = second.finish(id);
    assert_eq!(
        (finished.code, finished.stdout.as_str()),
        (Some(0), "finished\n")
    );
}

#[cfg(target_os = "linux")]
#[test]
fn reports_the_exit_code_of_a_real_time_signal() {
    let mut runner = Runner::start(&[]);
    let id = runner.spawn(script("kill -s RTMIN $$"));
    assert_eq!(runner.finish(id).code, Some(162));
}

#[test]
fn a_script_can_name_its_files_without_quotes_when_the_temporary_directory_needs_them() {
    let temp = TempDir::new();
    let spaced = temp.join("a b");
    std::fs::create_dir(&spaced).unwrap();
    let mut command = Command::new(env!("CARGO_BIN_EXE_lilac-remote"));
    command.arg("serve").env("TMPDIR", &spaced);
    let mut runner = Runner::start_command(command);
    let files = json!([{ "path": "/core/secret", "content": "hunter2" }]);
    let id = runner.spawn(with(script("wc -c < /core/secret"), "files", files));
    assert_eq!(runner.finish(id).stdout.trim(), "7");
}

#[test]
fn reports_a_failed_write_as_a_write() {
    let temp = TempDir::new();
    let mut runner = Runner::start_command(with_small_files(&temp));
    let id = runner.request(json!({
        "op": "write_file",
        "path": temp.join("out.txt"),
        "denyPaths": [],
        "content": "x".repeat(8192),
        "overwrite": false,
        "createParents": false,
    }));
    let reply = runner.reply(id);
    assert_eq!(
        reply["value"]["result"]["error"]["message"], "EFBIG: file too large, write",
        "{reply}"
    );
}

#[test]
fn a_supervisor_that_gets_no_command_ends_without_a_crash_when_nobody_reads_stderr() {
    let (stderr_reader, stderr) = std::io::pipe().unwrap();
    drop(stderr_reader);
    let status = Command::new(env!("CARGO_BIN_EXE_lilac-remote"))
        .arg("supervise")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(stderr)
        .status()
        .unwrap();
    assert_eq!(status.code(), Some(1), "{status}");
}

#[test]
fn a_supervisor_whose_input_ends_reports_the_exit_after_the_cleanup() {
    // The shell itself ends at once, and one child ignores the signal.
    assert_exit_follows_cleanup(&format!(
        "(trap '' TERM; exec sleep 300) & a=$!; {DETACH}sleep 301 & echo \"$a $!\" > $PIDS; wait"
    ));
}

#[test]
fn a_supervisor_whose_input_ends_reports_a_command_that_only_a_kill_ends() {
    assert_exit_follows_cleanup("trap '' TERM; echo $$ > $PIDS; exec sleep 300");
}

fn assert_exit_follows_cleanup(command: &str) {
    let dir = TempDir::new();
    let pids = dir.join("pids");
    let (mut control, supervisor_end) = UnixStream::pair().unwrap();
    let mut supervisor = Command::new(env!("CARGO_BIN_EXE_lilac-remote"))
        .arg("supervise")
        .stdin(Stdio::from(OwnedFd::from(supervisor_end)))
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .unwrap();
    let spec = script(&format!("PIDS={}; {command}", pids.display())).to_string();
    control
        .write_all(&(spec.len() as u32).to_be_bytes())
        .unwrap();
    control.write_all(spec.as_bytes()).unwrap();
    let mut statuses = BufReader::new(control.try_clone().unwrap()).lines();
    assert!(statuses.next().unwrap().unwrap().contains("started"));
    let recorded = read_pids(&pids);
    control.shutdown(std::net::Shutdown::Write).unwrap();
    let status = statuses.next().unwrap().unwrap();
    assert!(status.contains("exited"), "{status}");
    for pid in recorded {
        assert!(!process_exists(pid), "process {pid} survived");
    }
    supervisor.wait().unwrap();
}
