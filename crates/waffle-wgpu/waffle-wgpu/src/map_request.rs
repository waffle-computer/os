//! A buffer's pending map: which bytes have arrived, and the request for the next part.

use std::ops::Range;
use std::sync::{Arc, Mutex, Weak};

use waffle_gpu_sys::{CompletionBody, CompletionRecord, WireHandle, bitflags, enums};
use wgpu::custom::BufferMapCallback;
use wgpu::{BufferAddress, BufferAsyncError, MapMode};

use crate::connection::{GpuConnection, MAP_PART_BYTES, TokenCallback};
use crate::resources::BufferMappingState;

/// A `map_async` on its way. The bytes of a large read arrive in parts, one map command each.
pub(crate) struct PendingMap {
    pub(crate) id: u64,
    mode: MapMode,
    range: Range<BufferAddress>,
    /// Token of the part that was asked for and has not been answered.
    pub(crate) token: Option<u32>,
    data: Vec<u8>,
    pub(crate) callback: BufferMapCallback,
}

impl std::fmt::Debug for PendingMap {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("PendingMap")
            .field("id", &self.id)
            .field("mode", &self.mode)
            .field("range", &self.range)
            .field("token", &self.token)
            .field("arrived", &self.data.len())
            .finish()
    }
}

impl PendingMap {
    pub(crate) fn new(
        id: u64,
        mode: MapMode,
        range: Range<BufferAddress>,
        callback: BufferMapCallback,
    ) -> Self {
        Self {
            id,
            mode,
            range,
            token: None,
            data: Vec::new(),
            callback,
        }
    }

    fn missing_bytes(&self) -> u64 {
        self.range.end - self.range.start - self.data.len() as u64
    }

    /// Bytes to ask for next. Only a read can be cut.
    fn next_part_bytes(&self) -> u64 {
        match self.mode {
            MapMode::Read => self.missing_bytes().min(MAP_PART_BYTES),
            MapMode::Write => self.missing_bytes(),
        }
    }

    fn append(&mut self, bytes: Vec<u8>) {
        if self.data.is_empty() {
            self.data = bytes;
            self.data.reserve_exact(self.missing_bytes() as usize);
            return;
        }
        self.data.extend_from_slice(&bytes);
    }
}

/// Asks for the next part of one buffer's pending map and takes its reply.
#[derive(Clone)]
pub(crate) struct MapRequest {
    id: u64,
    /// The reply callback lives in the connection's table, so it holds the connection weakly.
    conn: Weak<GpuConnection>,
    buffer: WireHandle,
    mapping: Arc<Mutex<BufferMappingState>>,
    pub(crate) bytes: u64,
}

impl MapRequest {
    pub(crate) fn new(
        pending: &PendingMap,
        conn: &Arc<GpuConnection>,
        buffer: WireHandle,
        mapping: &Arc<Mutex<BufferMappingState>>,
    ) -> Self {
        Self {
            id: pending.id,
            conn: Arc::downgrade(conn),
            buffer,
            mapping: mapping.clone(),
            bytes: pending.next_part_bytes(),
        }
    }

    /// Returns `false` if no reply will come: the map was canceled or the connection has closed.
    pub(crate) fn send(self, conn: &GpuConnection) -> bool {
        let mut state = self.mapping.lock().unwrap();
        let Some(pending) = state.pending_map(self.id) else {
            return false;
        };
        let start = pending.range.start + pending.data.len() as u64;
        let mode_bits = match pending.mode {
            MapMode::Read => bitflags::MAP_MODE_READ,
            MapMode::Write => bitflags::MAP_MODE_WRITE,
        };
        let reply = self.clone();
        pending.token = conn.send_map(
            self.buffer,
            mode_bits,
            start..start + self.bytes,
            !pending.data.is_empty(),
            move |token| Box::new(move |record| reply.receive(token, record)) as TokenCallback,
        );
        if pending.token.is_some() {
            return true;
        }
        drop(state);
        conn.enqueue_user_callback(Box::new(move |_| self.finish(false)));
        false
    }

    /// Copies the bytes out before locking `mapping`, so a terminal payload error can settle other
    /// callbacks without holding this buffer's lock.
    fn receive(mut self, token: u32, record: Option<CompletionRecord>) {
        let conn = self.conn.upgrade();
        let bytes = record
            .zip(conn.as_deref())
            .and_then(|(record, conn)| read_map_reply(conn, record))
            .filter(|bytes| bytes.len() as u64 == self.bytes);
        if let Some(conn) = &conn {
            conn.map_reply_done();
        }
        let (Some(conn), Some(bytes)) = (conn, bytes) else {
            self.finish(false);
            return;
        };
        let next_part = {
            let mut state = self.mapping.lock().unwrap();
            let Some(pending) = state.pending_map(self.id) else {
                return;
            };
            debug_assert_eq!(pending.token, Some(token));
            pending.token = None;
            pending.append(bytes);
            pending.next_part_bytes()
        };
        if next_part == 0 {
            self.finish(true);
            return;
        }
        self.bytes = next_part;
        conn.request_map(self);
    }

    /// Ends the map and runs its callback, unless it was canceled.
    fn finish(self, mapped: bool) {
        let mut state = self.mapping.lock().unwrap();
        if state.pending_map(self.id).is_none() {
            return;
        }
        let Some(pending) = state.pending_map.take() else {
            return;
        };
        if mapped {
            let writable = pending.mode == MapMode::Write;
            *state = BufferMappingState::mapped(writable, pending.range.start, pending.data);
        }
        drop(state);
        if let Some(conn) = self.conn.upgrade() {
            conn.finish_map(self.id);
        }
        (pending.callback)(if mapped {
            Ok(())
        } else {
            Err(BufferAsyncError)
        });
    }
}

/// Reads the bytes a map reply publishes. The runtime publishes a copy-once payload for read
/// and write maps alike, so reading it also frees its slot.
pub(crate) fn read_map_reply(conn: &GpuConnection, record: CompletionRecord) -> Option<Vec<u8>> {
    let (payload, length) = match record.body {
        CompletionBody::MapResult {
            status,
            payload,
            length,
            ..
        } => {
            let bytes = conn.read_payload(payload, length).ok();
            return bytes.filter(|_| status == enums::MAP_ASYNC_STATUS_SUCCESS);
        }
        CompletionBody::Mapped { payload, length } => (payload, length),
        _ => return None,
    };
    conn.read_payload(payload, length).ok()
}
