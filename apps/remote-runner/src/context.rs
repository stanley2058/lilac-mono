//! What a file operation can use besides its request: input that Core streams, cancellation, and
//! the right to change files.

use std::collections::VecDeque;
use std::io::{self, Read};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::time::Duration;

use crate::errors::FsError;

#[derive(Clone)]
pub struct OperationContext {
    pub input: Input,
    cancelled: Arc<AtomicBool>,
    writes: Arc<WriteGate>,
}

impl OperationContext {
    pub fn new(input: Input, writes: Arc<WriteGate>) -> Self {
        Self {
            input,
            cancelled: Arc::default(),
            writes,
        }
    }

    pub fn cancel(&self) {
        self.cancelled.store(true, Ordering::SeqCst);
        self.input.fail();
    }

    pub fn is_cancelled(&self) -> bool {
        self.cancelled.load(Ordering::SeqCst)
    }

    pub fn check_cancelled(&self) -> Result<(), FsError> {
        if self.is_cancelled() {
            return Err(aborted());
        }
        Ok(())
    }

    /// Hold the permit during each change to a file. The session waits for it before it exits, so
    /// that a lost connection does not leave a file half written.
    pub fn start_write(&self) -> Result<WritePermit, FsError> {
        self.check_cancelled()?;
        WriteGate::enter(&self.writes).ok_or_else(aborted)
    }
}

pub fn aborted() -> FsError {
    FsError::other("ABORT_ERR", "The operation was aborted")
}

#[derive(Default)]
struct InputState {
    chunks: VecDeque<Vec<u8>>,
    offset: usize,
    ended: bool,
    failed: bool,
}

struct SharedInput {
    state: Mutex<InputState>,
    changed: Condvar,
    acknowledge: Box<dyn Fn(usize) + Send + Sync>,
}

/// Bytes that Core sends with a request. Reading them lets Core send more.
#[derive(Clone)]
pub struct Input {
    shared: Arc<SharedInput>,
}

impl Input {
    pub fn new(acknowledge: impl Fn(usize) + Send + Sync + 'static) -> Self {
        Self {
            shared: Arc::new(SharedInput {
                state: Mutex::default(),
                changed: Condvar::new(),
                acknowledge: Box::new(acknowledge),
            }),
        }
    }

    pub fn push(&self, bytes: &[u8]) {
        if !bytes.is_empty() {
            self.update(|state| state.chunks.push_back(bytes.to_vec()));
        }
    }

    pub fn end(&self) {
        self.update(|state| state.ended = true);
    }

    fn fail(&self) {
        self.update(|state| state.failed = true);
    }

    fn update(&self, change: impl FnOnce(&mut InputState)) {
        change(
            &mut self
                .shared
                .state
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner()),
        );
        self.shared.changed.notify_all();
    }
}

impl Read for Input {
    fn read(&mut self, buffer: &mut [u8]) -> io::Result<usize> {
        let state = self
            .shared
            .state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let mut state = self
            .shared
            .changed
            .wait_while(state, |state| {
                state.chunks.is_empty() && !state.ended && !state.failed
            })
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if state.failed {
            return Err(io::Error::other("the operation was aborted"));
        }
        let offset = state.offset;
        let Some(chunk) = state.chunks.front() else {
            return Ok(0);
        };
        let count = buffer.len().min(chunk.len() - offset);
        buffer[..count].copy_from_slice(&chunk[offset..offset + count]);
        if offset + count == chunk.len() {
            state.chunks.pop_front();
            state.offset = 0;
        } else {
            state.offset += count;
        }
        drop(state);
        (self.shared.acknowledge)(count);
        Ok(count)
    }
}

#[derive(Default)]
pub struct WriteGate {
    closed: AtomicBool,
    active: AtomicUsize,
    idle: Mutex<()>,
    changed: Condvar,
}

pub struct WritePermit {
    gate: Arc<WriteGate>,
}

impl WriteGate {
    fn enter(gate: &Arc<Self>) -> Option<WritePermit> {
        gate.active.fetch_add(1, Ordering::SeqCst);
        let permit = WritePermit {
            gate: Arc::clone(gate),
        };
        (!gate.closed.load(Ordering::SeqCst)).then_some(permit)
    }

    pub fn close(&self) {
        self.closed.store(true, Ordering::SeqCst);
    }

    pub fn wait_until_idle(&self, limit: Duration) {
        let guard = self
            .idle
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let _ = self
            .changed
            .wait_timeout_while(guard, limit, |()| self.active.load(Ordering::SeqCst) > 0);
    }
}

impl Drop for WritePermit {
    fn drop(&mut self) {
        let _guard = self
            .gate
            .idle
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        self.gate.active.fetch_sub(1, Ordering::SeqCst);
        self.gate.changed.notify_all();
    }
}

#[cfg(test)]
pub fn test_context() -> OperationContext {
    let input = Input::new(|_| {});
    input.end();
    OperationContext::new(input, Arc::default())
}

#[cfg(test)]
mod tests {
    use std::sync::mpsc::channel;

    use super::*;

    #[test]
    fn waits_for_a_write_in_progress_and_refuses_later_ones() {
        let writes = Arc::new(WriteGate::default());
        let context = OperationContext::new(Input::new(|_| {}), Arc::clone(&writes));
        let permit = context.start_write().expect("the gate is open");
        writes.close();
        assert!(context.start_write().is_err());

        let (idle, became_idle) = channel();
        std::thread::spawn(move || {
            writes.wait_until_idle(Duration::from_secs(30));
            let _ = idle.send(());
        });
        assert!(became_idle.recv_timeout(Duration::from_millis(50)).is_err());
        drop(permit);
        assert!(became_idle.recv_timeout(Duration::from_secs(10)).is_ok());
    }

    #[test]
    fn a_cancelled_operation_stops_waiting_for_input() {
        let context = OperationContext::new(Input::new(|_| {}), Arc::default());
        let mut input = context.input.clone();
        let reader = std::thread::spawn(move || input.read(&mut [0u8; 8]).is_err());
        context.cancel();
        assert!(reader.join().unwrap());
        assert!(context.start_write().is_err());
    }
}
