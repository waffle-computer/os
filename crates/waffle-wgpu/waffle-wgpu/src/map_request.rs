//! A buffer's pending map: which bytes have arrived, and the request for the next part.

use std::ops::Range;
use std::sync::{Arc, Mutex, Weak};

use waffle_gpu_sys::{CompletionBody, CompletionRecord, WireHandle, bitflags, enums};
use wgpu::custom::BufferMapCallback;
use wgpu::{BufferAddress, BufferAsyncError, MapMode};

use crate::connection::{GpuConnection, MAP_PART_BYTES, TokenCallback};
use crate::resources::BufferMappingState;
use crate::timeline::Timeline;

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

    /// Makes room for a read that takes several parts, before the first of them is asked for.
    fn reserve(&mut self, part: u64) -> bool {
        let total = self.range.end - self.range.start;
        if part == total || !self.data.is_empty() {
            return true;
        }
        usize::try_from(total).is_ok_and(|total| self.data.try_reserve_exact(total).is_ok())
    }

    fn append(&mut self, bytes: Vec<u8>) {
        if self.data.capacity() == 0 {
            self.data = bytes;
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
    timeline: Arc<Timeline>,
    buffer: WireHandle,
    mapping: Arc<Mutex<BufferMappingState>>,
    pub(crate) bytes: u64,
}

impl MapRequest {
    pub(crate) fn new(
        pending: &PendingMap,
        conn: &Arc<GpuConnection>,
        timeline: &Arc<Timeline>,
        buffer: WireHandle,
        mapping: &Arc<Mutex<BufferMappingState>>,
    ) -> Self {
        Self {
            id: pending.id,
            conn: Arc::downgrade(conn),
            timeline: timeline.clone(),
            buffer,
            mapping: mapping.clone(),
            bytes: pending.next_part_bytes(),
        }
    }

    /// Gives the request back if no reply will come: the map was canceled, its bytes don't fit in
    /// memory, or the connection has closed.
    pub(crate) fn send(self, conn: &GpuConnection) -> Result<(), Self> {
        let sent = self.write_command(conn);
        if sent { Ok(()) } else { Err(self) }
    }

    fn write_command(&self, conn: &GpuConnection) -> bool {
        let mut state = self.mapping.lock().unwrap();
        let Some(pending) = state.pending_map(self.id) else {
            return false;
        };
        if !pending.reserve(self.bytes) {
            return false;
        }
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
        pending.token.is_some()
    }

    /// Copies the bytes out before locking `mapping`, so a terminal payload error can settle other
    /// callbacks without holding this buffer's lock.
    fn receive(self, token: u32, record: Option<CompletionRecord>) {
        let Some(conn) = self.conn.upgrade() else {
            self.finish(false);
            return;
        };
        let missing = record
            .and_then(|record| read_map_reply(&conn, record))
            .filter(|bytes| bytes.len() as u64 == self.bytes)
            .and_then(|bytes| self.store(token, bytes));
        let next_part = missing.filter(|bytes| *bytes > 0).map(|bytes| Self {
            bytes,
            ..self.clone()
        });
        let has_next_part = next_part.is_some();
        conn.map_reply_done(next_part);
        if !has_next_part {
            self.finish(missing.is_some());
        }
    }

    /// Returns the size of the next part, or `None` if the map was canceled.
    fn store(&self, token: u32, bytes: Vec<u8>) -> Option<u64> {
        let mut state = self.mapping.lock().unwrap();
        let pending = state.pending_map(self.id)?;
        debug_assert_eq!(pending.token, Some(token));
        pending.token = None;
        pending.append(bytes);
        Some(pending.next_part_bytes())
    }

    /// Whether the map's callback has already run because it was canceled.
    pub(crate) fn is_canceled(&self) -> bool {
        self.mapping.lock().unwrap().pending_map(self.id).is_none()
    }

    /// The callback for a map whose next part was never asked for. It does nothing if the map was
    /// canceled.
    pub(crate) fn into_failure(self) -> TokenCallback {
        Box::new(move |_| self.finish(false))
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
        self.timeline.finish_map(self.id);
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
