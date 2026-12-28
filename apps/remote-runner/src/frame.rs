//! Frames between Core and one runner session.
//!
//! The runner first prints `MAGIC`, because a login shell can print text before it. After that both
//! directions carry frames: a big-endian `u32` payload length, a `u8` kind, a big-endian `u32`
//! call ID, and the payload. `apps/remote-runner/client/frames.ts` holds the other end.

use std::io::{self, Read, Write};
use std::sync::mpsc::{Receiver, SyncSender, sync_channel};
use std::thread::JoinHandle;

use crate::panics::AbortOnPanic;

pub const PROTOCOL_VERSION: u32 = 1;
pub const MAGIC: &[u8] = b"\0lilac-remote-session\n";
const HEADER_BYTES: usize = 9;
const MAX_PAYLOAD_BYTES: u32 = 512 * 1024 * 1024;
/// Larger replies are split, so that they do not hold back the output of other calls.
pub const CHUNK_BYTES: usize = 64 * 1024;
/// How much of one stream may be on its way before the receiver confirms that it used it.
pub const STREAM_WINDOW_BYTES: usize = 1024 * 1024;

/// Kinds that Core sends.
pub mod client {
    pub const REQUEST: u8 = 1;
    pub const INPUT: u8 = 2;
    pub const INPUT_END: u8 = 3;
    pub const CANCEL: u8 = 4;
    /// Payload: `u8` stream, big-endian `u32` byte count.
    pub const ACK: u8 = 5;
    pub const PING: u8 = 6;
    pub const TERMINATE: u8 = 7;
    pub const KILL: u8 = 8;
    /// Core is done with an exited process. Processes that it left behind keep running.
    pub const RELEASE: u8 = 9;
}

/// Kinds that the runner sends.
pub mod server {
    pub const HELLO: u8 = 64;
    /// Part of a reply: big-endian `u32` JSON length, the JSON, then binary data.
    pub const REPLY_PART: u8 = 65;
    pub const REPLY_END: u8 = 66;
    pub const STARTED: u8 = 67;
    pub const STDOUT: u8 = 68;
    pub const STDERR: u8 = 69;
    pub const STDOUT_END: u8 = 70;
    pub const STDERR_END: u8 = 71;
    pub const EXIT: u8 = 72;
    pub const PONG: u8 = 73;
    /// Payload: big-endian `u32` byte count of `INPUT` data used.
    pub const INPUT_ACK: u8 = 74;
}

pub struct Frame {
    pub kind: u8,
    pub id: u32,
    pub payload: Vec<u8>,
}

/// Reads one frame, or `None` at a clean end of the stream.
pub fn read_frame(reader: &mut impl Read) -> io::Result<Option<Frame>> {
    let mut header = [0u8; HEADER_BYTES];
    if !read_header(reader, &mut header)? {
        return Ok(None);
    }
    let length = u32::from_be_bytes([header[0], header[1], header[2], header[3]]);
    if length > MAX_PAYLOAD_BYTES {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            format!("frame of {length} bytes is too large"),
        ));
    }
    let mut payload = vec![0u8; length as usize];
    reader.read_exact(&mut payload)?;
    Ok(Some(Frame {
        kind: header[4],
        id: u32::from_be_bytes([header[5], header[6], header[7], header[8]]),
        payload,
    }))
}

fn read_header(reader: &mut impl Read, header: &mut [u8; HEADER_BYTES]) -> io::Result<bool> {
    let mut filled = 0;
    while filled < HEADER_BYTES {
        match reader.read(&mut header[filled..]) {
            Ok(0) if filled == 0 => return Ok(false),
            Ok(0) => return Err(io::ErrorKind::UnexpectedEof.into()),
            Ok(read) => filled += read,
            Err(error) if error.kind() == io::ErrorKind::Interrupted => continue,
            Err(error) => return Err(error),
        }
    }
    Ok(true)
}

/// The session's connection to Core is gone, so nothing can be sent.
#[derive(Debug)]
pub struct Disconnected;

/// Sends frames through one thread, so that senders take turns.
#[derive(Clone)]
pub struct FrameSender {
    queue: SyncSender<Vec<u8>>,
}

impl FrameSender {
    pub fn send(&self, kind: u8, id: u32, payload: &[u8]) -> Result<(), Disconnected> {
        let mut frame = Vec::with_capacity(HEADER_BYTES + payload.len());
        frame.extend_from_slice(&(payload.len() as u32).to_be_bytes());
        frame.push(kind);
        frame.extend_from_slice(&id.to_be_bytes());
        frame.extend_from_slice(payload);
        self.queue.send(frame).map_err(|_| Disconnected)
    }

    pub fn send_reply(&self, id: u32, json: &[u8], bytes: &[u8]) -> Result<(), Disconnected> {
        let mut head = Vec::with_capacity(4 + json.len());
        head.extend_from_slice(&(json.len() as u32).to_be_bytes());
        head.extend_from_slice(json);
        for chunk in head.chunks(CHUNK_BYTES).chain(bytes.chunks(CHUNK_BYTES)) {
            self.send(server::REPLY_PART, id, chunk)?;
        }
        self.send(server::REPLY_END, id, &[])
    }
}

/// Starts the writer thread. It ends when every sender is gone or when writing fails.
pub fn start_writer(
    mut output: impl Write + Send + 'static,
    on_failure: impl FnOnce() + Send + 'static,
) -> io::Result<(FrameSender, JoinHandle<()>)> {
    let (queue, frames): (SyncSender<Vec<u8>>, Receiver<Vec<u8>>) = sync_channel(16);
    let writer = std::thread::Builder::new().spawn(move || {
        let _guard = AbortOnPanic;
        for frame in frames {
            if output
                .write_all(&frame)
                .and_then(|()| output.flush())
                .is_err()
            {
                on_failure();
                return;
            }
        }
    })?;
    Ok((FrameSender { queue }, writer))
}
